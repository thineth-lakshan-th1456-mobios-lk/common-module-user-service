import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { lastValueFrom } from 'rxjs';
import { DatabaseService } from '../database/database.service';

export interface OutboxRow {
  id: string;
  event_type: string;
  payload: Record<string, unknown>;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
  processed_at: string | null;
}

@Injectable()
export class OutboxService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxService.name);
  private timer: NodeJS.Timeout | null = null;
  private isProcessing = false;

  constructor(
    private readonly db: DatabaseService,
    @Inject('AUTH_SERVICE') private readonly authClient: ClientProxy,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => {
      void this.processPendingEvents();
    }, 2000);
    this.logger.log('Outbox relay started (polling every 2s)');
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Polls PENDING outbox events and publishes them to RabbitMQ.
   */
  async processPendingEvents() {
    if (this.isProcessing) {
      return;
    }

    this.isProcessing = true;
    try {
      await this.db.withTransaction(async (client) => {
        const res = await client.query<OutboxRow>(
          `SELECT id, event_type, payload, status, attempts
           FROM outbox
           WHERE status = 'PENDING'
           ORDER BY created_at ASC
           LIMIT 10
           FOR UPDATE SKIP LOCKED`,
        );

        for (const row of res.rows) {
          try {
            await lastValueFrom(
              this.authClient.emit(row.event_type, row.payload),
            );
            await client.query(
              `UPDATE outbox
               SET status = 'PROCESSED', processed_at = NOW(), attempts = attempts + 1, last_error = NULL
               WHERE id = $1`,
              [row.id],
            );
            this.logger.log(
              `Outbox event ${row.id} (${row.event_type}) published to RabbitMQ`,
            );
          } catch (error) {
            const message = (error as Error).message;
            await client.query(
              `UPDATE outbox
               SET attempts = attempts + 1, last_error = $2
               WHERE id = $1`,
              [row.id, message],
            );
            this.logger.warn(
              `Outbox event ${row.id} failed to publish (will retry): ${message}`,
            );
          }
        }
      });
    } catch (error) {
      this.logger.error(
        `Outbox polling error: ${(error as Error).message}`,
      );
    } finally {
      this.isProcessing = false;
    }
  }
}
