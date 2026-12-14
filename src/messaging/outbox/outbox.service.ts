import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import * as amqp from 'amqplib';
import { randomUUID } from 'crypto';
import type { PoolClient } from 'pg';
import type { EntityManager } from 'typeorm';
import { DatabaseService } from '../../database/database.service';
import { OutboxEntity } from '../../database/entities/outbox.entity';

export interface OutboxRow {
  id: string;
  event_type: string;
  routing_target?: string;
  routing_key?: string | null;
  payload: Record<string, unknown>;
  status: string;
  attempts: number;
  max_attempts?: number;
  next_retry_at?: string | Date;
  last_error: string | null;
  correlation_id?: string | null;
  aggregate_id?: string | null;
  leased_until?: string | Date | null;
  lease_owner?: string | null;
  created_at: string;
  processed_at: string | null;
}

export interface EnqueueUserOutboxParams {
  eventType: string;
  routingTarget?: string;
  routingKey?: string | null;
  payload: Record<string, unknown>;
  correlationId?: string | null;
  aggregateId?: string | null;
  maxAttempts?: number;
}

export const AUTH_QUEUE_NAME = process.env.AUTH_RMQ_QUEUE || 'auth_queue';
export const AUTH_DLX_NAME = 'auth_dlx';
export const AUTH_DLQ_NAME = 'auth_dlq';
export const NOTIFICATION_QUEUE_NAME =
  process.env.NOTIFICATION_RMQ_QUEUE || 'notification_queue';
export const NOTIFICATION_DLX_NAME =
  process.env.NOTIFICATION_RMQ_DLX || 'notification_dlx';
export const NOTIFICATION_DLQ_NAME =
  process.env.NOTIFICATION_RMQ_DLQ || 'notification_dlq';

export const USER_EMAIL_OTP_EVENT = 'user.verification.email_otp.v1';
export const USER_MOBILE_OTP_EVENT = 'user.verification.mobile_otp.v1';
export const USER_REGISTERED_EVENT = 'user.registered.v1';

@Injectable()
export class OutboxService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxService.name);
  private readonly rabbitUrl =
    process.env.RABBITMQ_URL || 'amqp://guest:guest@localhost:5672';
  private readonly leaseSeconds =
    Number(process.env.OUTBOX_LEASE_SECONDS) || 30;
  private readonly leaseOwner = `${process.pid}:${randomUUID()}`;
  private timer: NodeJS.Timeout | null = null;
  private isProcessing = false;
  private pendingFlushRequested = false;
  private connection: amqp.ChannelModel | null = null;
  private confirmChannel: amqp.ConfirmChannel | null = null;

  constructor(private readonly db: DatabaseService) {}

  onModuleInit() {
    if (process.env.DISABLE_OUTBOX_POLLER === 'true') {
      return;
    }

    this.timer = setInterval(() => {
      void this.processPendingEvents();
    }, 2000);
    this.logger.log('Outbox relay started (polling every 2s)');
  }

  async onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.closeConfirmChannel();
  }

  private async closeConfirmChannel() {
    try {
      if (this.confirmChannel) {
        await this.confirmChannel.close();
      }
    } catch {
      // Ignore shutdown close errors.
    } finally {
      this.confirmChannel = null;
    }

    try {
      if (this.connection) {
        await this.connection.close();
      }
    } catch {
      // Ignore shutdown close errors.
    } finally {
      this.connection = null;
    }
  }

  protected async ensureConfirmChannel(): Promise<amqp.ConfirmChannel> {
    if (this.confirmChannel) {
      return this.confirmChannel;
    }

    const conn = await amqp.connect(this.rabbitUrl);
    conn.on('error', () => {
      this.confirmChannel = null;
      this.connection = null;
    });
    conn.on('close', () => {
      this.confirmChannel = null;
      this.connection = null;
    });

    const channel = await conn.createConfirmChannel();
    channel.on('error', () => {
      this.confirmChannel = null;
    });
    channel.on('close', () => {
      this.confirmChannel = null;
    });

    await channel.assertExchange(AUTH_DLX_NAME, 'direct', { durable: true });
    await channel.assertQueue(AUTH_DLQ_NAME, { durable: true });
    await channel.bindQueue(AUTH_DLQ_NAME, AUTH_DLX_NAME, AUTH_DLQ_NAME);
    await channel.assertQueue(AUTH_QUEUE_NAME, {
      durable: true,
      arguments: {
        'x-dead-letter-exchange': AUTH_DLX_NAME,
        'x-dead-letter-routing-key': AUTH_DLQ_NAME,
      },
    });

    await channel.assertExchange(NOTIFICATION_DLX_NAME, 'direct', {
      durable: true,
    });
    await channel.assertQueue(NOTIFICATION_DLQ_NAME, {
      durable: true,
      arguments: {
        'x-message-ttl':
          Number(process.env.NOTIFICATION_DLQ_TTL_MS) || 86_400_000,
      },
    });
    await channel.bindQueue(
      NOTIFICATION_DLQ_NAME,
      NOTIFICATION_DLX_NAME,
      NOTIFICATION_DLQ_NAME,
    );
    await channel.assertQueue(NOTIFICATION_QUEUE_NAME, {
      durable: true,
      arguments: {
        'x-dead-letter-exchange': NOTIFICATION_DLX_NAME,
        'x-dead-letter-routing-key': NOTIFICATION_DLQ_NAME,
      },
    });

    this.connection = conn;
    this.confirmChannel = channel;
    return channel;
  }

  /**
   * Enqueues an outbox message inside the caller's PostgreSQL transaction.
   */
  async enqueue(
    client: PoolClient,
    params: EnqueueUserOutboxParams,
  ): Promise<string> {
    const id = randomUUID();
    const maxAttempts =
      params.maxAttempts ?? (Number(process.env.OUTBOX_MAX_ATTEMPTS) || 5);
    const routingTarget = params.routingTarget || `queue:${AUTH_QUEUE_NAME}`;

    await client.query(
      `INSERT INTO outbox (id, event_type, routing_target, routing_key, payload, status, attempts, max_attempts, next_retry_at, correlation_id, aggregate_id)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'PENDING', 0, $6, NOW(), $7, $8)`,
      [
        id,
        params.eventType,
        routingTarget,
        params.routingKey ?? null,
        JSON.stringify(params.payload),
        maxAttempts,
        params.correlationId ?? null,
        params.aggregateId ?? null,
      ],
    );
    return id;
  }

  /**
   * Enqueues an outbox message using a TypeORM EntityManager transaction.
   */
  async enqueueWithManager(
    manager: EntityManager,
    params: EnqueueUserOutboxParams,
  ): Promise<string> {
    const id = randomUUID();
    const maxAttempts =
      params.maxAttempts ?? (Number(process.env.OUTBOX_MAX_ATTEMPTS) || 5);
    const routingTarget = params.routingTarget || `queue:${AUTH_QUEUE_NAME}`;

    const entity = manager.create(OutboxEntity, {
      id,
      eventType: params.eventType,
      routingTarget,
      routingKey: params.routingKey ?? null,
      payload: params.payload,
      status: 'PENDING',
      attempts: 0,
      maxAttempts,
      nextRetryAt: new Date(),
      correlationId: params.correlationId ?? null,
      aggregateId: params.aggregateId ?? null,
    });
    await manager.save(OutboxEntity, entity);
    return id;
  }

  /**
   * Publishes a single claimed outbox row using RabbitMQ publisher confirms
   * strictly outside PostgreSQL transactions.
   */
  protected async publishEvent(row: OutboxRow): Promise<void> {
    const channel = await this.ensureConfirmChannel();
    const body = Buffer.from(
      JSON.stringify({
        pattern: row.event_type,
        data: row.payload,
      }),
    );

    const options: amqp.Options.Publish = {
      persistent: true,
      contentType: 'application/json',
      messageId: row.id,
      correlationId: row.correlation_id ?? undefined,
    };

    const nestedPayload = row.payload?.payload as
      Record<string, unknown> | undefined;
    const rawExpiresAt = nestedPayload?.expiresAt ?? row.payload?.expiresAt;
    if (typeof rawExpiresAt === 'string') {
      const expiresAtMs = Date.parse(rawExpiresAt);
      if (!Number.isNaN(expiresAtMs)) {
        const remainingMs = Math.max(1000, expiresAtMs - Date.now());
        options.expiration = String(remainingMs);
      }
    }

    const routingTarget = row.routing_target || `queue:${AUTH_QUEUE_NAME}`;
    if (!routingTarget.startsWith('queue:')) {
      throw new Error(`Unsupported outbox routing_target: ${routingTarget}`);
    }
    const queueName = routingTarget.slice('queue:'.length);

    await new Promise<void>((resolve, reject) => {
      channel.sendToQueue(queueName, body, options, (err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
    await channel.waitForConfirms();
  }

  /**
   * Triggers a flush; if a flush cycle is active, schedules another cycle immediately afterward.
   */
  async triggerImmediateFlush(): Promise<number> {
    if (this.isProcessing) {
      this.pendingFlushRequested = true;
      return 0;
    }
    return this.processPendingEvents();
  }

  private async claimBatch(): Promise<OutboxRow[]> {
    return this.db.withTransaction(async (client) => {
      const res = await client.query<OutboxRow>(
        `WITH due AS (
           SELECT id
           FROM outbox
           WHERE status = 'PENDING'
             AND next_retry_at <= NOW()
             AND (leased_until IS NULL OR leased_until <= NOW())
           ORDER BY created_at ASC
           LIMIT 20
           FOR UPDATE SKIP LOCKED
         )
         UPDATE outbox o
         SET leased_until = NOW() + make_interval(secs => $1),
             lease_owner = $2
         FROM due
         WHERE o.id = due.id
         RETURNING o.id, o.event_type, o.routing_target, o.routing_key, o.payload, o.status, o.attempts, o.max_attempts, o.next_retry_at, o.correlation_id, o.aggregate_id, o.leased_until, o.lease_owner`,
        [this.leaseSeconds, this.leaseOwner],
      );
      return res.rows;
    });
  }

  private async markPublished(
    row: OutboxRow,
    nextAttempt: number,
  ): Promise<void> {
    await this.db.withTransaction(async (client) => {
      await client.query(
        `UPDATE outbox
         SET status = 'PROCESSED',
             processed_at = NOW(),
             attempts = $2,
             last_error = NULL,
             leased_until = NULL,
             lease_owner = NULL
         WHERE id = $1 AND lease_owner = $3`,
        [row.id, nextAttempt, row.lease_owner ?? this.leaseOwner],
      );
    });
  }

  private async markPublishFailed(
    row: OutboxRow,
    nextAttempt: number,
    safeMessage: string,
  ): Promise<void> {
    const maxAttempts = row.max_attempts ?? 5;
    await this.db.withTransaction(async (client) => {
      if (nextAttempt >= maxAttempts) {
        await client.query(
          `UPDATE outbox
           SET status = 'DEAD_LETTERED',
               attempts = $2,
               last_error = $3,
               leased_until = NULL,
               lease_owner = NULL
           WHERE id = $1 AND lease_owner = $4`,
          [
            row.id,
            nextAttempt,
            safeMessage,
            row.lease_owner ?? this.leaseOwner,
          ],
        );
        this.logger.error(
          `[correlationId=${row.correlation_id ?? 'none'}] Outbox event ${row.id} (${row.event_type}, aggregateId=${row.aggregate_id ?? 'none'}) reached DEAD_LETTERED after ${nextAttempt} attempts: ${safeMessage}`,
        );
      } else {
        const delaySeconds = Math.min(60, Math.pow(2, nextAttempt));
        await client.query(
          `UPDATE outbox
           SET attempts = $2,
               last_error = $3,
               next_retry_at = NOW() + make_interval(secs => $4),
               leased_until = NULL,
               lease_owner = NULL
           WHERE id = $1 AND lease_owner = $5`,
          [
            row.id,
            nextAttempt,
            safeMessage,
            delaySeconds,
            row.lease_owner ?? this.leaseOwner,
          ],
        );
        this.logger.warn(
          `[correlationId=${row.correlation_id ?? 'none'}] Outbox event ${row.id} (${row.event_type}) failed (attempt ${nextAttempt}/${maxAttempts}, retry in ${delaySeconds}s)`,
        );
      }
    });
  }

  /**
   * Claims due PENDING rows in a short DB transaction, publishes outside the DB transaction
   * with publisher confirms, and persists final status in a separate short transaction.
   */
  async processPendingEvents(): Promise<number> {
    if (this.isProcessing) {
      this.pendingFlushRequested = true;
      return 0;
    }

    this.isProcessing = true;
    let processedCount = 0;

    try {
      do {
        this.pendingFlushRequested = false;
        const claimedRows = await this.claimBatch();

        for (const row of claimedRows) {
          const nextAttempt = row.attempts + 1;
          try {
            await this.publishEvent(row);
            await this.markPublished(row, nextAttempt);
            processedCount += 1;
            this.logger.log(
              `[correlationId=${row.correlation_id ?? 'none'}] Outbox event ${row.id} (${row.event_type}) published`,
            );
          } catch (error) {
            const safeMessage =
              error instanceof Error
                ? error.message.slice(0, 500)
                : 'Publish failed';
            await this.closeConfirmChannel();
            await this.markPublishFailed(row, nextAttempt, safeMessage);
          }
        }
      } while (this.pendingFlushRequested);
    } catch (error) {
      this.logger.error(`Outbox polling error: ${(error as Error).message}`);
    } finally {
      this.isProcessing = false;
    }

    return processedCount;
  }
}
