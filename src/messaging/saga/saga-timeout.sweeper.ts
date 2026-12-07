import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { DatabaseService } from '../../database/database.service';
import { AccountSagaRow } from '../../services/users-lifecycle.service';

@Injectable()
export class SagaTimeoutSweeper implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SagaTimeoutSweeper.name);
  private timer: NodeJS.Timeout | null = null;
  private isSweeping = false;

  constructor(private readonly db: DatabaseService) {}

  onModuleInit(): void {
    if (process.env.DISABLE_OUTBOX_POLLER === 'true') {
      return;
    }

    const intervalMs = Number(process.env.SAGA_SWEEPER_INTERVAL_MS) || 15_000;
    this.timer = setInterval(() => {
      void this.sweepExpiredSagas();
    }, intervalMs);
    this.logger.log(`Saga timeout sweeper started (interval=${intervalMs}ms)`);
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Transitions expired non-terminal Sagas to TIMED_OUT_REQUIRES_OPS without
   * automatically restoring ACTIVE or releasing the Auth fence on ambiguous timeouts.
   */
  async sweepExpiredSagas(): Promise<number> {
    if (this.isSweeping) {
      return 0;
    }

    this.isSweeping = true;
    let timedOutCount = 0;

    try {
      await this.db.withTransaction(async (client) => {
        const res = await client.query<AccountSagaRow>(
          `SELECT id, user_id, saga_type, state, correlation_id
           FROM account_sagas
           WHERE expires_at < NOW()
             AND state IN (
               'STARTED',
               'AUTH_COMMAND_SENT',
               'AUTH_PREPARE_SENT',
               'USER_DELETED_FINALIZE_SENT',
               'COMPENSATING'
             )
           ORDER BY expires_at ASC
           LIMIT 20
           FOR UPDATE SKIP LOCKED`,
        );

        for (const saga of res.rows) {
          await client.query(
            `UPDATE account_sagas
             SET state = 'TIMED_OUT_REQUIRES_OPS',
                 last_error = 'SAGA_TIMEOUT_EXPIRED',
                 updated_at = NOW()
             WHERE id = $1`,
            [saga.id],
          );
          timedOutCount += 1;
          this.logger.error(
            `[correlationId=${saga.correlation_id}] Account Saga timed out (requires operational recovery): saga=${saga.id} user=${saga.user_id} type=${saga.saga_type} priorState=${saga.state}`,
          );
        }
      });
    } catch (error) {
      this.logger.error(
        `Saga timeout sweeper failed: ${(error as Error).message}`,
      );
    } finally {
      this.isSweeping = false;
    }

    return timedOutCount;
  }
}
