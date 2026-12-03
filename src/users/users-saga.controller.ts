import { Controller, Logger, OnModuleDestroy } from '@nestjs/common';
import { Ctx, EventPattern, Payload, RmqContext } from '@nestjs/microservices';
import * as amqp from 'amqplib';
import { randomUUID } from 'crypto';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../database/database.service';
import { OutboxService } from './outbox.service';
import { AccountSagaRow, LifecycleSagaType } from './users-lifecycle.service';

export interface UserSagaReplyEnvelope<TPayload> {
  eventId: string;
  eventType: string;
  version: '1.0';
  timestamp: string;
  producer: string;
  correlationId: string;
  causationId: string;
  idempotencyKey: string;
  payload: TPayload;
}

export interface AuthStepReplyPayload {
  sagaId: string;
  userId: string;
  sagaGeneration: number;
  previousCredentialStatus?: string | null;
  revokedSessionCount?: number;
  restoredCredentialStatus?: string | null;
  step?: string;
  errorCode?: string;
}

export class NonRetryableUserSagaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableUserSagaError';
  }
}

export const USER_QUEUE_NAME = process.env.USER_RMQ_QUEUE || 'user_queue';
export const USER_RETRY_QUEUE_NAME = 'user_retry_queue';
export const MAX_TRANSIENT_RMQ_RETRIES = 3;

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface RmqMessageLike {
  content: Buffer;
  properties?: {
    headers?: Record<string, unknown>;
    messageId?: string;
    correlationId?: string;
    contentType?: string;
  };
}

interface RmqChannelLike {
  ack: (msg: unknown) => void;
  nack: (msg: unknown, allUpTo: boolean, requeue: boolean) => void;
}

@Controller()
export class UsersSagaController implements OnModuleDestroy {
  private readonly logger = new Logger(UsersSagaController.name);
  private readonly rabbitUrl =
    process.env.RABBITMQ_URL || 'amqp://guest:guest@localhost:5672';
  private retryConnection: amqp.ChannelModel | null = null;
  private retryConfirmChannel: amqp.ConfirmChannel | null = null;

  constructor(
    private readonly db: DatabaseService,
    private readonly outboxService: OutboxService,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await this.closeRetryChannel();
  }

  private async closeRetryChannel(): Promise<void> {
    try {
      if (this.retryConfirmChannel) {
        await this.retryConfirmChannel.close();
      }
    } catch {
      // Ignore shutdown close errors.
    } finally {
      this.retryConfirmChannel = null;
    }

    try {
      if (this.retryConnection) {
        await this.retryConnection.close();
      }
    } catch {
      // Ignore shutdown close errors.
    } finally {
      this.retryConnection = null;
    }
  }

  protected computeRetryDelayMs(currentRetryCount: number): number {
    const baseMs = Number(process.env.RMQ_RETRY_BASE_DELAY_MS) || 1000;
    return Math.min(30_000, baseMs * Math.pow(2, currentRetryCount));
  }

  protected async ensureRetryConfirmChannel(): Promise<amqp.ConfirmChannel> {
    if (this.retryConfirmChannel) {
      return this.retryConfirmChannel;
    }

    const conn = await amqp.connect(this.rabbitUrl);
    conn.on('error', () => {
      this.retryConfirmChannel = null;
      this.retryConnection = null;
    });
    conn.on('close', () => {
      this.retryConfirmChannel = null;
      this.retryConnection = null;
    });

    const channel = await conn.createConfirmChannel();
    channel.on('error', () => {
      this.retryConfirmChannel = null;
    });
    channel.on('close', () => {
      this.retryConfirmChannel = null;
    });

    await channel.assertQueue(USER_RETRY_QUEUE_NAME, {
      durable: true,
      arguments: {
        'x-dead-letter-exchange': '',
        'x-dead-letter-routing-key': USER_QUEUE_NAME,
      },
    });

    this.retryConnection = conn;
    this.retryConfirmChannel = channel;
    return channel;
  }

  protected async publishDelayedRetryWithConfirm(
    content: Buffer,
    options: amqp.Options.Publish,
  ): Promise<void> {
    const channel = await this.ensureRetryConfirmChannel();
    await new Promise<void>((resolve, reject) => {
      channel.sendToQueue(USER_RETRY_QUEUE_NAME, content, options, (err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
    await channel.waitForConfirms();
  }

  private buildAuthCommandEnvelope(
    eventType: string,
    correlationId: string,
    causationId: string,
    idempotencyKey: string,
    payload: Record<string, unknown>,
  ) {
    return {
      eventId: randomUUID(),
      eventType,
      version: '1.0' as const,
      timestamp: new Date().toISOString(),
      producer: 'user-service' as const,
      correlationId,
      causationId,
      idempotencyKey,
      payload,
    };
  }

  private assertValidReplyEnvelope(
    envelope: UserSagaReplyEnvelope<AuthStepReplyPayload> | undefined,
  ): {
    eventId: string;
    eventType: string;
    correlationId: string;
    sagaId: string;
    userId: string;
    sagaGeneration: number;
    payload: AuthStepReplyPayload;
  } {
    if (!envelope || !envelope.payload) {
      throw new NonRetryableUserSagaError('Malformed Saga reply envelope');
    }

    const { payload } = envelope;
    if (
      typeof envelope.eventId !== 'string' ||
      !UUID_REGEX.test(envelope.eventId) ||
      typeof payload.sagaId !== 'string' ||
      !UUID_REGEX.test(payload.sagaId) ||
      typeof payload.userId !== 'string' ||
      !UUID_REGEX.test(payload.userId) ||
      typeof payload.sagaGeneration !== 'number' ||
      !Number.isInteger(payload.sagaGeneration) ||
      payload.sagaGeneration <= 0
    ) {
      throw new NonRetryableUserSagaError(
        'Invalid eventId, sagaId, userId, or sagaGeneration in Saga reply',
      );
    }

    return {
      eventId: envelope.eventId,
      eventType: envelope.eventType,
      correlationId:
        typeof envelope.correlationId === 'string' &&
        envelope.correlationId.trim().length > 0
          ? envelope.correlationId.trim()
          : randomUUID(),
      sagaId: payload.sagaId,
      userId: payload.userId,
      sagaGeneration: payload.sagaGeneration,
      payload,
    };
  }

  private async hasProcessedEvent(
    client: PoolClient,
    eventId: string,
  ): Promise<boolean> {
    const res = await client.query<{ event_id: string }>(
      `SELECT event_id FROM processed_events WHERE event_id = $1`,
      [eventId],
    );
    return res.rows.length > 0;
  }

  private async markEventProcessed(
    client: PoolClient,
    eventId: string,
    eventType: string,
  ): Promise<void> {
    await client.query(
      `INSERT INTO processed_events (event_id, event_type)
       VALUES ($1, $2)
       ON CONFLICT (event_id) DO NOTHING`,
      [eventId, eventType],
    );
  }

  private async enqueueCompleteSaga(
    client: PoolClient,
    saga: AccountSagaRow,
    correlationId: string,
    causationId: string,
    terminalOutcome: 'COMPLETED' | 'COMPENSATED',
  ): Promise<void> {
    const envelope = this.buildAuthCommandEnvelope(
      'auth.account.complete_saga.v1',
      correlationId,
      causationId,
      `saga:${saga.id}:complete:${terminalOutcome.toLowerCase()}`,
      {
        sagaId: saga.id,
        userId: saga.user_id,
        sagaType: saga.saga_type,
        sagaGeneration: Number(saga.saga_generation),
        terminalOutcome,
      },
    );

    await this.outboxService.enqueue(client, {
      eventType: 'auth.account.complete_saga.v1',
      payload: envelope as unknown as Record<string, unknown>,
      correlationId,
      aggregateId: saga.user_id,
    });
  }

  private async processMessage(
    eventName: string,
    context: RmqContext,
    fn: () => Promise<void>,
  ): Promise<void> {
    const channel = context.getChannelRef() as RmqChannelLike;
    const originalMsg = context.getMessage() as RmqMessageLike;

    try {
      await fn();
      channel.ack(originalMsg);
      void this.outboxService.triggerImmediateFlush();
    } catch (error) {
      if (error instanceof NonRetryableUserSagaError) {
        this.logger.error(
          `Non-retryable error in "${eventName}", routing to DLQ: ${error.message}`,
        );
        channel.nack(originalMsg, false, false);
        return;
      }

      const headers = originalMsg?.properties?.headers ?? {};
      const currentRetry = Number(headers['x-retry-count'] ?? 0);

      if (
        currentRetry < MAX_TRANSIENT_RMQ_RETRIES &&
        Buffer.isBuffer(originalMsg?.content)
      ) {
        const nextRetry = currentRetry + 1;
        const delayMs = this.computeRetryDelayMs(currentRetry);

        try {
          await this.publishDelayedRetryWithConfirm(originalMsg.content, {
            persistent: true,
            expiration: String(delayMs),
            contentType:
              originalMsg.properties?.contentType || 'application/json',
            messageId: originalMsg.properties?.messageId,
            correlationId: originalMsg.properties?.correlationId,
            headers: {
              ...headers,
              'x-retry-count': nextRetry,
            },
          });
          channel.ack(originalMsg);
          this.logger.warn(
            `Transient error in "${eventName}" (scheduled retry ${nextRetry}/${MAX_TRANSIENT_RMQ_RETRIES} in ${delayMs}ms): ${(error as Error).message}`,
          );
          return;
        } catch (retryPublishError) {
          await this.closeRetryChannel();
          this.logger.error(
            `Failed to confirm delayed retry for "${eventName}"; leaving message unacked/requeued: ${(retryPublishError as Error).message}`,
          );
          channel.nack(originalMsg, false, true);
          return;
        }
      }

      this.logger.error(
        `Exhausted retries (${currentRetry}) in "${eventName}", routing to DLQ: ${(error as Error).message}`,
      );
      channel.nack(originalMsg, false, false);
    }
  }

  async processAuthDeactivated(
    envelope: UserSagaReplyEnvelope<AuthStepReplyPayload>,
  ): Promise<void> {
    await this.completeUserTransition(envelope, {
      expectedSagaType: 'DEACTIVATE',
      targetUserStatus: 'DEACTIVATED',
      setDeactivatedAt: true,
      setDeletedAt: false,
      setReactivatedAt: false,
      replyName: 'user.account.auth_deactivated.v1',
    });
  }

  async processAuthSoftDeleted(
    envelope: UserSagaReplyEnvelope<AuthStepReplyPayload>,
  ): Promise<void> {
    await this.completeUserTransition(envelope, {
      expectedSagaType: 'SOFT_DELETE',
      targetUserStatus: 'DELETED',
      setDeactivatedAt: true,
      setDeletedAt: true,
      setReactivatedAt: false,
      replyName: 'user.account.auth_soft_deleted.v1',
    });
  }

  async processAuthReactivated(
    envelope: UserSagaReplyEnvelope<AuthStepReplyPayload>,
  ): Promise<void> {
    await this.completeUserTransition(envelope, {
      expectedSagaType: 'REACTIVATE',
      targetUserStatus: 'ACTIVE',
      setDeactivatedAt: false,
      setDeletedAt: false,
      setReactivatedAt: true,
      replyName: 'user.account.auth_reactivated.v1',
    });
  }

  private async completeUserTransition(
    envelope: UserSagaReplyEnvelope<AuthStepReplyPayload>,
    spec: {
      expectedSagaType: LifecycleSagaType;
      targetUserStatus: 'DEACTIVATED' | 'DELETED' | 'ACTIVE';
      setDeactivatedAt: boolean;
      setDeletedAt: boolean;
      setReactivatedAt: boolean;
      replyName: string;
    },
  ): Promise<void> {
    const msg = this.assertValidReplyEnvelope(envelope);

    await this.db.withTransaction(async (client) => {
      if (await this.hasProcessedEvent(client, msg.eventId)) {
        return;
      }

      const sagaRes = await client.query<AccountSagaRow>(
        `SELECT * FROM account_sagas WHERE id = $1 FOR UPDATE`,
        [msg.sagaId],
      );
      const saga = sagaRes.rows[0];
      if (!saga) {
        throw new NonRetryableUserSagaError(
          `account_sagas row missing for ${spec.replyName}: sagaId=${msg.sagaId}`,
        );
      }

      if (
        saga.user_id !== msg.userId ||
        saga.saga_type !== spec.expectedSagaType
      ) {
        throw new NonRetryableUserSagaError(
          `Mismatched ${spec.replyName} metadata for sagaId=${msg.sagaId}`,
        );
      }

      if (Number(saga.saga_generation) !== msg.sagaGeneration) {
        this.logger.warn(
          `[correlationId=${msg.correlationId}] Ignoring stale generation reply ${spec.replyName} for saga=${msg.sagaId}`,
        );
        await this.markEventProcessed(client, msg.eventId, spec.replyName);
        return;
      }

      if (
        saga.state === 'COMPLETED' ||
        saga.state === 'COMPENSATED' ||
        saga.state === 'FAILED'
      ) {
        await this.markEventProcessed(client, msg.eventId, spec.replyName);
        return;
      }

      if (
        saga.state !== 'AUTH_COMMAND_SENT' &&
        saga.state !== 'TIMED_OUT_REQUIRES_OPS'
      ) {
        throw new NonRetryableUserSagaError(
          `Unexpected Saga state=${saga.state} for ${spec.replyName}`,
        );
      }

      const updatedUser = await client.query<{ id: string }>(
        `UPDATE users
         SET status = $2,
             deactivated_at = CASE WHEN $5 THEN NULL WHEN $3 THEN COALESCE(deactivated_at, NOW()) ELSE deactivated_at END,
             deleted_at = CASE WHEN $4 THEN COALESCE(deleted_at, NOW()) ELSE deleted_at END,
             reactivated_at = CASE WHEN $5 THEN NOW() ELSE reactivated_at END,
             updated_at = NOW(),
             version = version + 1
         WHERE id = $1
         RETURNING id`,
        [
          saga.user_id,
          spec.targetUserStatus,
          spec.setDeactivatedAt,
          spec.setDeletedAt,
          spec.setReactivatedAt,
        ],
      );

      if (updatedUser.rows.length === 0) {
        throw new NonRetryableUserSagaError(
          `Cannot complete ${spec.replyName}: user profile missing for saga=${saga.id}`,
        );
      }

      await client.query(
        `UPDATE account_sagas
         SET state = 'COMPLETED',
             previous_credential_status = COALESCE(previous_credential_status, $2),
             last_error = NULL,
             completed_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [saga.id, msg.payload.previousCredentialStatus ?? null],
      );

      await this.enqueueCompleteSaga(
        client,
        saga,
        msg.correlationId,
        msg.eventId,
        'COMPLETED',
      );
      await this.markEventProcessed(client, msg.eventId, spec.replyName);
    });
  }

  async processHardDeletePrepared(
    envelope: UserSagaReplyEnvelope<AuthStepReplyPayload>,
  ): Promise<void> {
    const msg = this.assertValidReplyEnvelope(envelope);
    const replyName = 'user.account.hard_delete_prepared.v1';

    await this.db.withTransaction(async (client) => {
      if (await this.hasProcessedEvent(client, msg.eventId)) {
        return;
      }

      const sagaRes = await client.query<AccountSagaRow>(
        `SELECT * FROM account_sagas WHERE id = $1 FOR UPDATE`,
        [msg.sagaId],
      );
      const saga = sagaRes.rows[0];
      if (!saga) {
        throw new NonRetryableUserSagaError(
          `account_sagas row missing for ${replyName}: sagaId=${msg.sagaId}`,
        );
      }

      if (saga.user_id !== msg.userId || saga.saga_type !== 'HARD_DELETE') {
        throw new NonRetryableUserSagaError(
          `Mismatched ${replyName} metadata for sagaId=${msg.sagaId}`,
        );
      }

      if (Number(saga.saga_generation) !== msg.sagaGeneration) {
        await this.markEventProcessed(client, msg.eventId, replyName);
        return;
      }

      if (
        saga.state === 'USER_DELETED_FINALIZE_SENT' ||
        saga.state === 'HARD_DELETE_FINALIZE_FAILED_RECOVERABLE' ||
        saga.state === 'COMPLETED' ||
        saga.state === 'COMPENSATED'
      ) {
        await this.markEventProcessed(client, msg.eventId, replyName);
        return;
      }

      if (
        saga.state !== 'AUTH_PREPARE_SENT' &&
        saga.state !== 'TIMED_OUT_REQUIRES_OPS'
      ) {
        throw new NonRetryableUserSagaError(
          `Unexpected Saga state=${saga.state} for ${replyName}`,
        );
      }

      // Irreversible boundary: permanently remove user profile row.
      await client.query(`DELETE FROM users WHERE id = $1`, [saga.user_id]);

      await client.query(
        `UPDATE account_sagas
         SET state = 'USER_DELETED_FINALIZE_SENT',
             previous_credential_status = COALESCE(previous_credential_status, $2),
             updated_at = NOW()
         WHERE id = $1`,
        [saga.id, msg.payload.previousCredentialStatus ?? null],
      );

      const finalizeEnvelope = this.buildAuthCommandEnvelope(
        'auth.account.finalize_hard_delete.v1',
        msg.correlationId,
        msg.eventId,
        `saga:${saga.id}:finalize`,
        {
          sagaId: saga.id,
          userId: saga.user_id,
          sagaGeneration: Number(saga.saga_generation),
        },
      );
      await this.outboxService.enqueue(client, {
        eventType: 'auth.account.finalize_hard_delete.v1',
        payload: finalizeEnvelope as unknown as Record<string, unknown>,
        correlationId: msg.correlationId,
        aggregateId: saga.user_id,
      });

      await this.markEventProcessed(client, msg.eventId, replyName);
    });
  }

  async processHardDeleted(
    envelope: UserSagaReplyEnvelope<AuthStepReplyPayload>,
  ): Promise<void> {
    const msg = this.assertValidReplyEnvelope(envelope);
    const replyName = 'user.account.hard_deleted.v1';

    await this.db.withTransaction(async (client) => {
      if (await this.hasProcessedEvent(client, msg.eventId)) {
        return;
      }

      const sagaRes = await client.query<AccountSagaRow>(
        `SELECT * FROM account_sagas WHERE id = $1 FOR UPDATE`,
        [msg.sagaId],
      );
      const saga = sagaRes.rows[0];
      if (!saga) {
        throw new NonRetryableUserSagaError(
          `account_sagas row missing for ${replyName}: sagaId=${msg.sagaId}`,
        );
      }

      if (saga.user_id !== msg.userId || saga.saga_type !== 'HARD_DELETE') {
        throw new NonRetryableUserSagaError(
          `Mismatched ${replyName} metadata for sagaId=${msg.sagaId}`,
        );
      }

      if (Number(saga.saga_generation) !== msg.sagaGeneration) {
        await this.markEventProcessed(client, msg.eventId, replyName);
        return;
      }

      if (saga.state === 'COMPLETED') {
        await this.markEventProcessed(client, msg.eventId, replyName);
        return;
      }

      const eligibleStates = [
        'USER_DELETED_FINALIZE_SENT',
        'TIMED_OUT_REQUIRES_OPS',
        'HARD_DELETE_FINALIZE_FAILED_RECOVERABLE',
      ];
      if (!eligibleStates.includes(saga.state)) {
        throw new NonRetryableUserSagaError(
          `Unexpected Saga state=${saga.state} for ${replyName}`,
        );
      }

      // C-1 guard: confirm user profile is permanently absent before forward completion.
      const userCheck = await client.query<{ id: string }>(
        `SELECT id FROM users WHERE id = $1 LIMIT 1`,
        [saga.user_id],
      );
      if (userCheck.rows.length > 0) {
        throw new NonRetryableUserSagaError(
          `Cannot complete hard_delete saga=${saga.id}: user profile still exists`,
        );
      }

      await client.query(
        `UPDATE account_sagas
         SET state = 'COMPLETED',
             last_error = NULL,
             completed_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [saga.id],
      );

      await this.enqueueCompleteSaga(
        client,
        saga,
        msg.correlationId,
        msg.eventId,
        'COMPLETED',
      );
      await this.markEventProcessed(client, msg.eventId, replyName);
    });
  }

  async processAuthFailed(
    envelope: UserSagaReplyEnvelope<AuthStepReplyPayload>,
  ): Promise<void> {
    const msg = this.assertValidReplyEnvelope(envelope);
    const replyName = 'user.account.auth_failed.v1';
    const errorCode =
      typeof msg.payload.errorCode === 'string' &&
      msg.payload.errorCode.trim().length > 0
        ? msg.payload.errorCode.trim().slice(0, 120)
        : 'AUTH_STEP_FAILED';

    await this.db.withTransaction(async (client) => {
      if (await this.hasProcessedEvent(client, msg.eventId)) {
        return;
      }

      const sagaRes = await client.query<AccountSagaRow>(
        `SELECT * FROM account_sagas WHERE id = $1 FOR UPDATE`,
        [msg.sagaId],
      );
      const saga = sagaRes.rows[0];
      if (!saga) {
        throw new NonRetryableUserSagaError(
          `account_sagas row missing for ${replyName}: sagaId=${msg.sagaId}`,
        );
      }

      if (
        saga.user_id !== msg.userId ||
        Number(saga.saga_generation) !== msg.sagaGeneration
      ) {
        await this.markEventProcessed(client, msg.eventId, replyName);
        return;
      }

      if (
        saga.state === 'COMPLETED' ||
        saga.state === 'COMPENSATED' ||
        saga.state === 'FAILED'
      ) {
        await this.markEventProcessed(client, msg.eventId, replyName);
        return;
      }

      // Past irreversible hard-delete boundary: transition to dedicated recoverable state; never restore user.
      const userExistsRes =
        saga.saga_type === 'HARD_DELETE'
          ? await client.query<{ id: string }>(
              `SELECT id FROM users WHERE id = $1 LIMIT 1`,
              [saga.user_id],
            )
          : { rows: [{ id: saga.user_id }] };
      const pastIrreversibleBoundary =
        saga.state === 'USER_DELETED_FINALIZE_SENT' ||
        saga.state === 'HARD_DELETE_FINALIZE_FAILED_RECOVERABLE' ||
        (saga.saga_type === 'HARD_DELETE' && userExistsRes.rows.length === 0);

      if (pastIrreversibleBoundary) {
        await client.query(
          `UPDATE account_sagas
           SET state = 'HARD_DELETE_FINALIZE_FAILED_RECOVERABLE',
               last_error = $2,
               updated_at = NOW()
           WHERE id = $1`,
          [saga.id, errorCode],
        );
        this.logger.error(
          `[correlationId=${msg.correlationId}] Irreversible HARD_DELETE finalization failed (marked HARD_DELETE_FINALIZE_FAILED_RECOVERABLE) for saga=${saga.id} user=${saga.user_id}: ${errorCode}`,
        );
        await this.markEventProcessed(client, msg.eventId, replyName);
        return;
      }

      const prevCred = msg.payload.previousCredentialStatus ?? null;
      if (!prevCred) {
        // Auth did not mutate credentials or lock auth_user_saga_fence; restore user locally.
        await client.query(
          `UPDATE users
           SET status = $2,
               updated_at = NOW(),
               version = version + 1
           WHERE id = $1`,
          [saga.user_id, saga.previous_user_status],
        );
        await client.query(
          `UPDATE account_sagas
           SET state = 'COMPENSATED',
               last_error = $2,
               completed_at = NOW(),
               updated_at = NOW()
           WHERE id = $1`,
          [saga.id, errorCode],
        );
      } else {
        await client.query(
          `UPDATE account_sagas
           SET state = 'COMPENSATING',
               previous_credential_status = COALESCE(previous_credential_status, $2),
               last_error = $3,
               updated_at = NOW()
           WHERE id = $1`,
          [saga.id, prevCred, errorCode],
        );
        const compensateEnvelope = this.buildAuthCommandEnvelope(
          'auth.account.compensate_prepare.v1',
          msg.correlationId,
          msg.eventId,
          `saga:${saga.id}:compensate`,
          {
            sagaId: saga.id,
            userId: saga.user_id,
            sagaGeneration: Number(saga.saga_generation),
          },
        );
        await this.outboxService.enqueue(client, {
          eventType: 'auth.account.compensate_prepare.v1',
          payload: compensateEnvelope as unknown as Record<string, unknown>,
          correlationId: msg.correlationId,
          aggregateId: saga.user_id,
        });
      }

      await this.markEventProcessed(client, msg.eventId, replyName);
    });
  }

  async processAuthCompensated(
    envelope: UserSagaReplyEnvelope<AuthStepReplyPayload>,
  ): Promise<void> {
    const msg = this.assertValidReplyEnvelope(envelope);
    const replyName = 'user.account.compensated.v1';

    await this.db.withTransaction(async (client) => {
      if (await this.hasProcessedEvent(client, msg.eventId)) {
        return;
      }

      const sagaRes = await client.query<AccountSagaRow>(
        `SELECT * FROM account_sagas WHERE id = $1 FOR UPDATE`,
        [msg.sagaId],
      );
      const saga = sagaRes.rows[0];
      if (!saga) {
        throw new NonRetryableUserSagaError(
          `account_sagas row missing for ${replyName}: sagaId=${msg.sagaId}`,
        );
      }

      if (
        saga.user_id !== msg.userId ||
        Number(saga.saga_generation) !== msg.sagaGeneration
      ) {
        await this.markEventProcessed(client, msg.eventId, replyName);
        return;
      }

      if (saga.state === 'COMPENSATED') {
        await this.markEventProcessed(client, msg.eventId, replyName);
        return;
      }

      if (
        saga.state === 'USER_DELETED_FINALIZE_SENT' ||
        saga.state === 'HARD_DELETE_FINALIZE_FAILED_RECOVERABLE' ||
        saga.state === 'COMPLETED' ||
        saga.state === 'FAILED'
      ) {
        throw new NonRetryableUserSagaError(
          `Cannot apply compensation reply in state=${saga.state} for saga=${saga.id}`,
        );
      }

      const existingUser = await client.query<{ id: string }>(
        `SELECT id FROM users WHERE id = $1 LIMIT 1`,
        [saga.user_id],
      );
      if (existingUser.rows.length === 0) {
        throw new NonRetryableUserSagaError(
          `Cannot apply compensation reply: user profile already deleted for saga=${saga.id}`,
        );
      }

      await client.query(
        `UPDATE users
         SET status = $2,
             deactivated_at = CASE WHEN $2 = 'ACTIVE' THEN NULL ELSE deactivated_at END,
             deleted_at = CASE WHEN $2 = 'DELETED' THEN deleted_at ELSE NULL END,
             updated_at = NOW(),
             version = version + 1
         WHERE id = $1`,
        [saga.user_id, saga.previous_user_status],
      );

      await client.query(
        `UPDATE account_sagas
         SET state = 'COMPENSATED',
             previous_credential_status = COALESCE(previous_credential_status, $2),
             completed_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [saga.id, msg.payload.restoredCredentialStatus ?? null],
      );

      await this.enqueueCompleteSaga(
        client,
        saga,
        msg.correlationId,
        msg.eventId,
        'COMPENSATED',
      );
      await this.markEventProcessed(client, msg.eventId, replyName);
    });
  }

  @EventPattern('user.account.auth_deactivated.v1')
  handleAuthDeactivated(
    @Payload() data: UserSagaReplyEnvelope<AuthStepReplyPayload>,
    @Ctx() context: RmqContext,
  ): Promise<void> {
    return this.processMessage(
      'user.account.auth_deactivated.v1',
      context,
      () => this.processAuthDeactivated(data),
    );
  }

  @EventPattern('user.account.auth_soft_deleted.v1')
  handleAuthSoftDeleted(
    @Payload() data: UserSagaReplyEnvelope<AuthStepReplyPayload>,
    @Ctx() context: RmqContext,
  ): Promise<void> {
    return this.processMessage(
      'user.account.auth_soft_deleted.v1',
      context,
      () => this.processAuthSoftDeleted(data),
    );
  }

  @EventPattern('user.account.auth_reactivated.v1')
  handleAuthReactivated(
    @Payload() data: UserSagaReplyEnvelope<AuthStepReplyPayload>,
    @Ctx() context: RmqContext,
  ): Promise<void> {
    return this.processMessage(
      'user.account.auth_reactivated.v1',
      context,
      () => this.processAuthReactivated(data),
    );
  }

  @EventPattern('user.account.hard_delete_prepared.v1')
  handleHardDeletePrepared(
    @Payload() data: UserSagaReplyEnvelope<AuthStepReplyPayload>,
    @Ctx() context: RmqContext,
  ): Promise<void> {
    return this.processMessage(
      'user.account.hard_delete_prepared.v1',
      context,
      () => this.processHardDeletePrepared(data),
    );
  }

  @EventPattern('user.account.hard_deleted.v1')
  handleHardDeleted(
    @Payload() data: UserSagaReplyEnvelope<AuthStepReplyPayload>,
    @Ctx() context: RmqContext,
  ): Promise<void> {
    return this.processMessage(
      'user.account.hard_deleted.v1',
      context,
      () => this.processHardDeleted(data),
    );
  }

  @EventPattern('user.account.auth_failed.v1')
  handleAuthFailed(
    @Payload() data: UserSagaReplyEnvelope<AuthStepReplyPayload>,
    @Ctx() context: RmqContext,
  ): Promise<void> {
    return this.processMessage(
      'user.account.auth_failed.v1',
      context,
      () => this.processAuthFailed(data),
    );
  }

  @EventPattern('user.account.compensated.v1')
  handleAuthCompensated(
    @Payload() data: UserSagaReplyEnvelope<AuthStepReplyPayload>,
    @Ctx() context: RmqContext,
  ): Promise<void> {
    return this.processMessage(
      'user.account.compensated.v1',
      context,
      () => this.processAuthCompensated(data),
    );
  }
}
