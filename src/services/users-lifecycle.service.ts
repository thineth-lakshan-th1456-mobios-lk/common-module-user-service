import { HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { createHmac, randomUUID } from 'crypto';
import type { PoolClient } from 'pg';
import { AuthenticatedPrincipal } from '../common/guards/jwt-auth.guard';
import { IntrospectionService } from '../common/auth/introspection.service';
import { ApiErrorException } from '../common/errors/api-error.exception';
import { DatabaseService } from '../database/database.service';
import {
  AccountDeletePolicy,
  AccountPolicyConfig,
} from '../config/account-policy.config';
import { AccountReasonCode } from '../dto/account-lifecycle.dto';
import { OutboxService } from '../messaging/outbox/outbox.service';

export type LifecycleSagaType =
  'DEACTIVATE' | 'SOFT_DELETE' | 'HARD_DELETE' | 'REACTIVATE';

export interface AccountSagaRow {
  id: string;
  user_id: string;
  saga_generation: string | number;
  saga_type: LifecycleSagaType;
  policy: AccountDeletePolicy;
  state: string;
  previous_user_status: string;
  previous_credential_status: string | null;
  initiated_by: string;
  correlation_id: string;
  reason_code?: string | null;
  idempotency_key: string | null;
  request_hash: string | null;
  last_error: string | null;
  expires_at: Date | string;
  created_at: Date | string;
  updated_at: Date | string;
  completed_at: Date | string | null;
}

interface LockedUserRow {
  id: string;
  status: string;
  version: number;
}

interface PgErrorWithConstraint extends Error {
  code?: string;
  constraint?: string;
}

@Injectable()
export class UsersLifecycleService {
  private readonly logger = new Logger(UsersLifecycleService.name);
  private readonly sagaTimeoutSeconds = Math.max(
    1,
    Math.ceil((Number(process.env.SAGA_TIMEOUT_MS) || 300_000) / 1000),
  );

  constructor(
    private readonly db: DatabaseService,
    private readonly policyConfig: AccountPolicyConfig,
    private readonly outboxService: OutboxService,
    @Optional() private readonly introspectionService?: IntrospectionService,
  ) {}

  private computeRequestHash(
    sagaType: LifecycleSagaType,
    userId: string,
    reasonCode?: AccountReasonCode,
  ): string {
    const canonical = JSON.stringify({
      sagaType,
      userId,
      reasonCode: reasonCode ?? null,
    });
    return createHmac('sha256', 'req15-idempotency-request-hash')
      .update(canonical)
      .digest('hex');
  }

  private normalizeIdempotencyKey(
    rawHeader?: string | string[],
  ): string | null {
    if (rawHeader === undefined) {
      return null;
    }
    const candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (typeof candidate !== 'string' || candidate.trim().length === 0) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Idempotency-Key header must not be empty',
      );
    }
    const trimmed = candidate.trim();
    if (trimmed.length > 128) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Idempotency-Key header must not exceed 128 characters',
      );
    }
    return trimmed;
  }

  private assertActionAuthorized(
    principal: AuthenticatedPrincipal,
    targetUserId: string,
    requiredPermission: 'user.deactivate' | 'user.delete' | 'user.reactivate',
  ): void {
    if (principal.tokenUse === 'reactivation') {
      const validSelfReactivation =
        requiredPermission === 'user.reactivate' &&
        principal.sub === targetUserId &&
        principal.scope === 'account:reactivate';
      if (!validSelfReactivation) {
        throw new ApiErrorException(
          HttpStatus.FORBIDDEN,
          'AUTH_FORBIDDEN',
          'Insufficient permissions to perform this operation',
        );
      }
      return;
    }

    const isOwner = principal.sub === targetUserId;
    const isAdmin =
      Array.isArray(principal.permissions) &&
      principal.permissions.includes(requiredPermission);

    if (!isOwner && !isAdmin) {
      throw new ApiErrorException(
        HttpStatus.FORBIDDEN,
        'AUTH_FORBIDDEN',
        'Insufficient permissions to perform this operation',
      );
    }
  }

  private buildCommandEnvelope(
    eventType: string,
    correlationId: string,
    idempotencyKey: string,
    payload: Record<string, unknown>,
  ) {
    const eventId = randomUUID();
    return {
      eventId,
      eventType,
      version: '1.0' as const,
      timestamp: new Date().toISOString(),
      producer: 'user-service' as const,
      correlationId,
      causationId: eventId,
      idempotencyKey,
      payload,
    };
  }

  private buildInitiatedMessage(sagaType: LifecycleSagaType): string {
    if (sagaType === 'DEACTIVATE') {
      return 'Account deactivation initiated';
    }
    if (sagaType === 'REACTIVATE') {
      return 'Account reactivation initiated';
    }
    return 'Account deletion initiated';
  }

  private buildInitiatedResponse(
    sagaType: LifecycleSagaType,
    data: { userId: string; status: string },
  ) {
    return {
      success: true,
      message: this.buildInitiatedMessage(sagaType),
      data,
    };
  }

  async initiateDeactivation(params: {
    userId: string;
    principal: AuthenticatedPrincipal;
    correlationId: string;
    idempotencyKeyHeader?: string | string[];
    reasonCode?: AccountReasonCode;
  }) {
    this.assertActionAuthorized(
      params.principal,
      params.userId,
      'user.deactivate',
    );
    return this.initiateLifecycleSaga({
      userId: params.userId,
      principal: params.principal,
      correlationId: params.correlationId,
      idempotencyKeyHeader: params.idempotencyKeyHeader,
      reasonCode: params.reasonCode,
      sagaType: 'DEACTIVATE',
      policy: this.policyConfig.getDeletePolicy(),
    });
  }

  async initiateReactivation(params: {
    userId: string;
    principal: AuthenticatedPrincipal;
    correlationId: string;
    idempotencyKeyHeader?: string | string[];
    reasonCode?: AccountReasonCode;
  }) {
    this.assertActionAuthorized(
      params.principal,
      params.userId,
      'user.reactivate',
    );
    return this.initiateLifecycleSaga({
      userId: params.userId,
      principal: params.principal,
      correlationId: params.correlationId,
      idempotencyKeyHeader: params.idempotencyKeyHeader,
      reasonCode: params.reasonCode,
      sagaType: 'REACTIVATE',
      policy: this.policyConfig.getDeletePolicy(),
    });
  }

  async initiateDeletion(params: {
    userId: string;
    principal: AuthenticatedPrincipal;
    correlationId: string;
    idempotencyKeyHeader?: string | string[];
    reasonCode?: AccountReasonCode;
  }) {
    this.assertActionAuthorized(params.principal, params.userId, 'user.delete');
    const policy = this.policyConfig.getDeletePolicy();
    return this.initiateLifecycleSaga({
      userId: params.userId,
      principal: params.principal,
      correlationId: params.correlationId,
      idempotencyKeyHeader: params.idempotencyKeyHeader,
      reasonCode: params.reasonCode,
      sagaType: policy === 'hard_delete' ? 'HARD_DELETE' : 'SOFT_DELETE',
      policy,
    });
  }

  private async initiateLifecycleSaga(params: {
    userId: string;
    principal: AuthenticatedPrincipal;
    correlationId: string;
    idempotencyKeyHeader?: string | string[];
    reasonCode?: AccountReasonCode;
    sagaType: LifecycleSagaType;
    policy: AccountDeletePolicy;
  }) {
    const idempotencyKey = this.normalizeIdempotencyKey(
      params.idempotencyKeyHeader,
    );
    const requestHash = this.computeRequestHash(
      params.sagaType,
      params.userId,
      params.reasonCode,
    );

    try {
      const outcome = await this.db.withTransaction(async (client) => {
        if (idempotencyKey) {
          const existing = await this.findScopedIdempotentSaga(
            client,
            params.principal.sub,
            params.userId,
            idempotencyKey,
          );
          if (existing) {
            return this.resolveIdempotentHit(
              existing,
              params.sagaType,
              requestHash,
            );
          }
        }

        const userRes = await client.query<LockedUserRow>(
          `SELECT id, status, version
           FROM users
           WHERE id = $1
           FOR UPDATE`,
          [params.userId],
        );

        const userRow = userRes.rows[0];
        if (!userRow) {
          throw new ApiErrorException(
            HttpStatus.NOT_FOUND,
            'USER_NOT_FOUND',
            'Target user account was not found',
          );
        }

        // Re-check scoped idempotency AFTER acquiring the user row FOR UPDATE lock
        // so concurrent identical HTTP retries replay 202 instead of failing with 409.
        if (idempotencyKey) {
          const lockedExisting = await this.findScopedIdempotentSaga(
            client,
            params.principal.sub,
            params.userId,
            idempotencyKey,
          );
          if (lockedExisting) {
            return this.resolveIdempotentHit(
              lockedExisting,
              params.sagaType,
              requestHash,
            );
          }
        }

        this.validateStateTransition(userRow.status, params.sagaType);

        if (
          params.sagaType === 'REACTIVATE' &&
          params.principal.tokenUse === 'reactivation'
        ) {
          if (!this.introspectionService) {
            throw new ApiErrorException(
              HttpStatus.SERVICE_UNAVAILABLE,
              'DEPENDENCY_UNAVAILABLE',
              'Reactivation token verification service is unavailable',
            );
          }
          const consumed =
            await this.introspectionService.consumeReactivationToken(
              params.principal.jti,
              params.userId,
              params.correlationId,
            );
          if (!consumed) {
            throw new ApiErrorException(
              HttpStatus.UNAUTHORIZED,
              'AUTH_TOKEN_REVOKED',
              'Reactivation token has already been used or expired',
            );
          }
        }

        const genRes = await client.query<{ next_gen: string | number }>(
          `SELECT COALESCE(MAX(saga_generation), 0) + 1 AS next_gen
           FROM account_sagas
           WHERE user_id = $1`,
          [params.userId],
        );
        const sagaGeneration = Number(genRes.rows[0].next_gen);

        const pendingStatus =
          params.sagaType === 'DEACTIVATE'
            ? 'PENDING_DEACTIVATION'
            : params.sagaType === 'REACTIVATE'
              ? 'PENDING_REACTIVATION'
              : 'PENDING_DELETION';

        await client.query(
          `UPDATE users
           SET status = $2,
               updated_at = NOW(),
               version = version + 1
           WHERE id = $1`,
          [params.userId, pendingStatus],
        );

        const sagaId = randomUUID();
        const initialState =
          params.sagaType === 'HARD_DELETE'
            ? 'AUTH_PREPARE_SENT'
            : 'AUTH_COMMAND_SENT';

        await client.query(
          `INSERT INTO account_sagas (
             id, user_id, saga_generation, saga_type, policy, state,
             previous_user_status, initiated_by, correlation_id,
             reason_code, idempotency_key, request_hash, expires_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, $9,
             $10, $11, $12, NOW() + make_interval(secs => $13)
           )`,
          [
            sagaId,
            params.userId,
            sagaGeneration,
            params.sagaType,
            params.policy,
            initialState,
            userRow.status,
            params.principal.sub,
            params.correlationId,
            params.reasonCode ?? null,
            idempotencyKey,
            requestHash,
            this.sagaTimeoutSeconds,
          ],
        );

        const eventType =
          params.sagaType === 'DEACTIVATE'
            ? 'auth.account.deactivate.v1'
            : params.sagaType === 'REACTIVATE'
              ? 'auth.account.reactivate.v1'
              : params.sagaType === 'SOFT_DELETE'
                ? 'auth.account.soft_delete.v1'
                : 'auth.account.prepare_hard_delete.v1';

        const commandPayload: Record<string, unknown> = {
          sagaId,
          userId: params.userId,
          sagaGeneration,
        };
        if (params.sagaType !== 'HARD_DELETE' && params.reasonCode) {
          commandPayload.reasonCode = params.reasonCode;
        }
        if (params.sagaType === 'REACTIVATE') {
          commandPayload.actorId = params.principal.sub;
        }

        const envelope = this.buildCommandEnvelope(
          eventType,
          params.correlationId,
          `saga:${sagaId}:step1`,
          commandPayload,
        );

        await this.outboxService.enqueue(client, {
          eventType,
          payload: envelope as unknown as Record<string, unknown>,
          correlationId: params.correlationId,
          aggregateId: params.userId,
        });

        return {
          userId: params.userId,
          status: pendingStatus,
          sagaId,
          idempotentReplay: false,
        };
      });

      if (!outcome.idempotentReplay) {
        void this.outboxService.triggerImmediateFlush();
        this.logger.log(
          `[correlationId=${params.correlationId}] Initiated ${params.sagaType} saga=${outcome.sagaId} for user=${params.userId}`,
        );
      }

      return this.buildInitiatedResponse(params.sagaType, {
        userId: outcome.userId,
        status: outcome.status,
      });
    } catch (error) {
      const pgErr = error as PgErrorWithConstraint;
      if (pgErr?.code === '23505') {
        if (
          pgErr.constraint === 'uq_account_sagas_scoped_idempotency' &&
          idempotencyKey
        ) {
          const existingRes = await this.db.query<AccountSagaRow>(
            `SELECT * FROM account_sagas
             WHERE initiated_by = $1 AND user_id = $2 AND idempotency_key = $3`,
            [params.principal.sub, params.userId, idempotencyKey],
          );
          if (existingRes.rows[0]) {
            const replayed = this.resolveIdempotentHit(
              existingRes.rows[0],
              params.sagaType,
              requestHash,
            );
            return this.buildInitiatedResponse(params.sagaType, {
              userId: replayed.userId,
              status: replayed.status,
            });
          }
        }

        if (pgErr.constraint === 'uq_account_sagas_active_user') {
          throw new ApiErrorException(
            HttpStatus.CONFLICT,
            'ACCOUNT_OPERATION_IN_PROGRESS',
            'An active account lifecycle operation is already in progress for this user',
          );
        }
      }

      throw error;
    }
  }

  private async findScopedIdempotentSaga(
    client: PoolClient,
    initiatedBy: string,
    userId: string,
    idempotencyKey: string,
  ): Promise<AccountSagaRow | null> {
    const res = await client.query<AccountSagaRow>(
      `SELECT *
       FROM account_sagas
       WHERE initiated_by = $1 AND user_id = $2 AND idempotency_key = $3
       LIMIT 1`,
      [initiatedBy, userId, idempotencyKey],
    );
    return res.rows[0] ?? null;
  }

  private resolveIdempotentHit(
    existing: AccountSagaRow,
    expectedType: LifecycleSagaType,
    expectedHash: string,
  ) {
    if (
      existing.saga_type !== expectedType ||
      existing.request_hash !== expectedHash
    ) {
      throw new ApiErrorException(
        HttpStatus.CONFLICT,
        'IDEMPOTENCY_KEY_CONFLICT',
        'Idempotency-Key was already used with a different operation or request payload',
      );
    }

    let status: string;
    if (existing.state === 'COMPLETED' && existing.saga_type === 'DEACTIVATE') {
      status = 'DEACTIVATED';
    } else if (
      existing.state === 'COMPLETED' &&
      (existing.saga_type === 'SOFT_DELETE' ||
        existing.saga_type === 'HARD_DELETE')
    ) {
      status = 'DELETED';
    } else if (
      existing.state === 'COMPLETED' &&
      existing.saga_type === 'REACTIVATE'
    ) {
      status = 'ACTIVE';
    } else if (existing.state === 'COMPENSATED') {
      status = existing.previous_user_status;
    } else {
      status =
        existing.saga_type === 'DEACTIVATE'
          ? 'PENDING_DEACTIVATION'
          : existing.saga_type === 'REACTIVATE'
            ? 'PENDING_REACTIVATION'
            : 'PENDING_DELETION';
    }

    return {
      userId: existing.user_id,
      status,
      sagaId: existing.id,
      idempotentReplay: true,
    };
  }

  private validateStateTransition(
    currentStatus: string,
    sagaType: LifecycleSagaType,
  ): void {
    if (
      currentStatus === 'PENDING_DEACTIVATION' ||
      currentStatus === 'PENDING_DELETION' ||
      currentStatus === 'PENDING_REACTIVATION'
    ) {
      throw new ApiErrorException(
        HttpStatus.CONFLICT,
        'ACCOUNT_OPERATION_IN_PROGRESS',
        'An account lifecycle operation is already in progress',
      );
    }

    if (sagaType === 'REACTIVATE') {
      if (currentStatus === 'ACTIVE') {
        throw new ApiErrorException(
          HttpStatus.CONFLICT,
          'ACCOUNT_ALREADY_ACTIVE',
          'Account is already active',
        );
      }
      if (currentStatus !== 'DEACTIVATED') {
        throw new ApiErrorException(
          HttpStatus.CONFLICT,
          'INVALID_ACCOUNT_STATE',
          `Account in status ${currentStatus} cannot be reactivated`,
        );
      }
      return;
    }

    if (currentStatus === 'PENDING' || currentStatus === 'DELETED') {
      throw new ApiErrorException(
        HttpStatus.CONFLICT,
        'INVALID_ACCOUNT_STATE',
        `Account in status ${currentStatus} cannot transition to ${sagaType}`,
      );
    }

    if (currentStatus === 'DEACTIVATED' && sagaType === 'DEACTIVATE') {
      throw new ApiErrorException(
        HttpStatus.CONFLICT,
        'ACCOUNT_ALREADY_DEACTIVATED',
        'Account is already deactivated',
      );
    }
  }
}
