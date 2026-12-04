import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { randomUUID } from 'crypto';
import { firstValueFrom, timeout } from 'rxjs';
import { DatabaseService } from '../database/database.service';
import { CompleteProfileDto } from './dto/complete-profile.dto';
import { RegisterUserDto } from './dto/register-user.dto';
import { OutboxRow } from './outbox.service';

interface CreateCredentialsResponse {
  success: boolean;
  message: string;
  credentialId?: string;
  userId?: string;
  email?: string;
}

export interface CreateOAuthUserPayload {
  userId: string;
  credentialId: string;
  email: string;
  name?: string;
  provider?: string;
  idempotencyKey?: string;
}

export interface CreateOAuthUserResult {
  success: boolean;
  message: string;
  user?: UserProfileDto;
  idempotentReplay?: boolean;
}

export interface DeleteOAuthUserPayload {
  userId?: string;
  credentialId?: string;
  idempotencyKey?: string;
}

export interface DeleteOAuthUserResult {
  success: boolean;
  message: string;
  deletedCount: number;
  idempotentReplay?: boolean;
}

export interface UserRecord {
  id: string;
  name: string;
  email: string;
  credential_id: string;
  phone: string | null;
  profile_completed: boolean;
  profile_completed_at: string | null;
  created_at: string;
}

export interface UserProfileDto {
  id: string;
  name: string;
  email: string;
  credentialId: string;
  phone: string | null;
  profileCompleted: boolean;
  profileCompletedAt: string | null;
  createdAt: string;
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
          `INSERT INTO users (id, name, email, credential_id, profile_completed, profile_completed_at)
           VALUES ($1, $2, $3, $4, TRUE, NOW())
           RETURNING id, name, email, credential_id, phone, profile_completed, profile_completed_at, created_at`,
          [userId, dto.name.trim(), normalizedEmail, authResponse.credentialId],
        );

        return inserted.rows[0];
      });

      this.logger.log(`Registered user ${savedUser.id} (${savedUser.email})`);

      return {
        success: true,
        message: 'User registered and credentials created successfully',
        user: this.toProfileDto(savedUser),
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
   * Idempotently provisions a skeleton user record from OAuth registration with `profile_completed = FALSE`.
   */
  async createOAuthUser(
    payload: CreateOAuthUserPayload,
  ): Promise<CreateOAuthUserResult> {
    const normalizedEmail = payload?.email?.trim().toLowerCase();
    const userId = payload?.userId?.trim();
    const credentialId = payload?.credentialId?.trim();

    if (!userId || !credentialId || !normalizedEmail) {
      return {
        success: false,
        message: 'userId, credentialId, and email are required',
      };
    }

    const displayName =
      payload.name?.trim() || normalizedEmail.split('@')[0] || 'User';
    const idempotencyKey =
      payload.idempotencyKey || `oauth-create:${userId}`;

    return this.db.withTransaction(async (client) => {
      const cached = await client.query<{ response: CreateOAuthUserResult }>(
        'SELECT response FROM processed_messages WHERE idempotency_key = $1',
        [idempotencyKey],
      );

      if (cached.rows.length > 0) {
        return { ...cached.rows[0].response, idempotentReplay: true };
      }

      const existing = await client.query<{ id: string }>(
        'SELECT id FROM users WHERE email = $1 OR id = $2 LIMIT 1',
        [normalizedEmail, userId],
      );

      let result: CreateOAuthUserResult;
      if (existing.rows.length > 0) {
        result = {
          success: false,
          message: `User already exists for ${normalizedEmail}`,
        };
      } else {
        const inserted = await client.query<UserRecord>(
          `INSERT INTO users (
             id, name, email, credential_id, profile_completed, profile_completed_at
           )
           VALUES ($1, $2, $3, $4, FALSE, NULL)
           RETURNING id, name, email, credential_id, phone, profile_completed, profile_completed_at, created_at`,
          [userId, displayName, normalizedEmail, credentialId],
        );

        const user = this.toProfileDto(inserted.rows[0]);
        result = {
          success: true,
          message: 'OAuth user created successfully',
          user,
        };
      }

      await client.query(
        `INSERT INTO processed_messages (idempotency_key, action, response)
         VALUES ($1, $2, $3::jsonb)`,
        [idempotencyKey, 'create_oauth_user', JSON.stringify(result)],
      );

      return result;
    });
  }

  /**
   * Idempotent Saga compensation: deletes an OAuth-provisioned user if auth_service rolled back.
   */
  async deleteOAuthUser(
    payload: DeleteOAuthUserPayload,
  ): Promise<DeleteOAuthUserResult> {
    const userId = payload?.userId?.trim();
    const credentialId = payload?.credentialId?.trim();

    if (!userId && !credentialId) {
      throw new Error('delete_oauth_user requires userId or credentialId');
    }

    const idempotencyKey =
      payload.idempotencyKey ||
      `delete-oauth:${userId ?? credentialId ?? 'unknown'}`;

    return this.db.withTransaction(async (client) => {
      const cached = await client.query<{ response: DeleteOAuthUserResult }>(
        'SELECT response FROM processed_messages WHERE idempotency_key = $1',
        [idempotencyKey],
      );

      if (cached.rows.length > 0) {
        return { ...cached.rows[0].response, idempotentReplay: true };
      }

      const res = userId
        ? await client.query('DELETE FROM users WHERE id = $1', [userId])
        : await client.query('DELETE FROM users WHERE credential_id = $1', [
            credentialId,
          ]);
      const deletedCount = res.rowCount ?? 0;

      const result: DeleteOAuthUserResult = {
        success: true,
        message:
          deletedCount > 0
            ? `Rolled back OAuth user ${userId ?? credentialId}`
            : `No OAuth user present to roll back for ${userId ?? credentialId}`,
        deletedCount,
      };

      await client.query(
        `INSERT INTO processed_messages (idempotency_key, action, response)
         VALUES ($1, $2, $3::jsonb)`,
        [idempotencyKey, 'delete_oauth_user', JSON.stringify(result)],
      );

      return result;
    });
  }

  /**
   * Retrieves the authenticated user's profile and completion status from PostgreSQL.
   */
  async getProfile(userId: string): Promise<UserProfileDto> {
    const res = await this.db.query<UserRecord>(
      `SELECT id, name, email, credential_id, phone, profile_completed, profile_completed_at, created_at
       FROM users
       WHERE id = $1
       LIMIT 1`,
      [userId],
    );

    if (res.rows.length === 0) {
      throw new NotFoundException('User profile not found');
    }

    return this.toProfileDto(res.rows[0]);
  }

  /**
   * Completes an OAuth-registered user's profile and marks `profile_completed = TRUE`.
   */
  async completeProfile(
    userId: string,
    dto: CompleteProfileDto,
  ): Promise<UserProfileDto> {
    const trimmedName = dto?.name?.trim();
    if (!trimmedName) {
      throw new BadRequestException('name must not be empty');
    }

    const normalizedPhone = dto?.phone !== undefined ? dto.phone.trim() || null : undefined;

    const res = await this.db.query<UserRecord>(
      `UPDATE users
       SET name = $2,
           phone = COALESCE($3, phone),
           profile_completed = TRUE,
           profile_completed_at = COALESCE(profile_completed_at, NOW())
       WHERE id = $1
       RETURNING id, name, email, credential_id, phone, profile_completed, profile_completed_at, created_at`,
      [userId, trimmedName, normalizedPhone ?? null],
    );

    if (res.rows.length === 0) {
      throw new NotFoundException('User profile not found');
    }

    return this.toProfileDto(res.rows[0]);
  }

  private toProfileDto(row: UserRecord): UserProfileDto {
    return {
      id: row.id,
      name: row.name,
      email: row.email,
      credentialId: row.credential_id,
      phone: row.phone ?? null,
      profileCompleted: row.profile_completed,
      profileCompletedAt: row.profile_completed_at
        ? new Date(row.profile_completed_at).toISOString()
        : null,
      createdAt:
        typeof row.created_at === 'string'
          ? row.created_at
          : new Date(row.created_at).toISOString(),
    };
  }

  /**
   * Lists all registered users from PostgreSQL.
   */
  async findAll(): Promise<UserRecord[]> {
    const res = await this.db.query<UserRecord>(
      'SELECT id, name, email, credential_id, phone, profile_completed, profile_completed_at, created_at FROM users ORDER BY created_at DESC',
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
