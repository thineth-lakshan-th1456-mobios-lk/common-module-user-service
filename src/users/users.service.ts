import {
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { randomUUID } from 'crypto';
import { firstValueFrom, timeout } from 'rxjs';
import { DatabaseService } from '../database/database.service';
import { RegisterUserDto } from './dto/register-user.dto';
import { OutboxRow } from './outbox.service';

interface CreateCredentialsResponse {
  success: boolean;
  message: string;
  credentialId?: string;
  userId?: string;
  email?: string;
}

export interface UserRecord {
  id: string;
  name: string;
  email: string;
  credential_id: string;
  created_at: string;
}

@Injectable()
export class UsersService implements OnModuleInit {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    @Inject('AUTH_SERVICE') private readonly authClient: ClientProxy,
    private readonly db: DatabaseService,
  ) {}

  async onModuleInit() {
    try {
      await this.authClient.connect();
      this.logger.log('Connected to RabbitMQ AUTH_SERVICE client');
    } catch (error) {
      await this.authClient.close();
      this.logger.warn(
        `Initial RabbitMQ connection deferred: ${this.formatError(error)}`,
      );
    }
  }

  private formatError(error: unknown): string {
    if (error instanceof Error && error.message) {
      return error.message;
    }
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }

  /**
   * Registers a user via Saga: creates credentials in auth-service, persists user in Postgres,
   * and writes a compensating event to the Outbox table if local persistence fails.
   */
  async register(dto: RegisterUserDto) {
    const userId = randomUUID();
    const normalizedEmail = dto.email.trim().toLowerCase();

    this.logger.log(
      `Sending "create_credentials" RPC to auth-service for ${normalizedEmail}`,
    );

    let authResponse: CreateCredentialsResponse;
    try {
      authResponse = await firstValueFrom(
        this.authClient
          .send<CreateCredentialsResponse>('create_credentials', {
            userId,
            email: normalizedEmail,
            password: dto.password,
            idempotencyKey: `create:${userId}`,
          })
          .pipe(timeout(10000)),
      );
    } catch (error) {
      this.logger.error(
        `RabbitMQ RPC error while registering ${normalizedEmail}: ${this.formatError(error)}`,
      );
      throw new ServiceUnavailableException({
        success: false,
        message: 'Failed to communicate with auth service via RabbitMQ',
      });
    }

    if (!authResponse?.success || !authResponse.credentialId) {
      this.logger.warn(
        `Auth service rejected credentials for ${normalizedEmail}: ${authResponse?.message}`,
      );
      throw new ConflictException({
        success: false,
        message: authResponse?.message || 'Credential creation failed',
      });
    }

    try {
      const savedUser = await this.db.withTransaction(async (client) => {
        if (dto.simulateUserFailure) {
          throw new Error('Simulated user_service database failure');
        }

        const inserted = await client.query<UserRecord>(
          `INSERT INTO users (id, name, email, credential_id)
           VALUES ($1, $2, $3, $4)
           RETURNING id, name, email, credential_id, created_at`,
          [userId, dto.name.trim(), normalizedEmail, authResponse.credentialId],
        );

        return inserted.rows[0];
      });

      this.logger.log(`Registered user ${savedUser.id} (${savedUser.email})`);

      return {
        success: true,
        message: 'User registered and credentials created successfully',
        user: {
          id: savedUser.id,
          name: savedUser.name,
          email: savedUser.email,
          credentialId: savedUser.credential_id,
          createdAt: savedUser.created_at,
        },
      };
    } catch (localError) {
      this.logger.error(
        `User persistence failed for ${normalizedEmail}: ${(localError as Error).message}. Recording Outbox compensation...`,
      );

      const outboxId = randomUUID();
      await this.db.query(
        `INSERT INTO outbox (id, event_type, payload, status)
         VALUES ($1, $2, $3::jsonb, 'PENDING')`,
        [
          outboxId,
          'delete_credentials',
          JSON.stringify({
            credentialId: authResponse.credentialId,
            email: normalizedEmail,
            idempotencyKey: `delete:${outboxId}`,
            simulateAuthPoison: dto.simulateAuthPoison ?? false,
          }),
        ],
      );

      throw new InternalServerErrorException({
        success: false,
        message:
          'User registration failed; rollback event queued in Outbox for auth_service',
        outboxEventId: outboxId,
        credentialId: authResponse.credentialId,
      });
    }
  }

  /**
   * Lists all registered users from PostgreSQL.
   */
  async findAll(): Promise<UserRecord[]> {
    const res = await this.db.query<UserRecord>(
      'SELECT id, name, email, credential_id, created_at FROM users ORDER BY created_at DESC',
    );
    return res.rows;
  }

  /**
   * Lists Outbox events from PostgreSQL for inspection.
   */
  async findOutbox(): Promise<OutboxRow[]> {
    const res = await this.db.query<OutboxRow>(
      'SELECT id, event_type, payload, status, attempts, last_error, created_at, processed_at FROM outbox ORDER BY created_at DESC LIMIT 50',
    );
    return res.rows;
  }
}
