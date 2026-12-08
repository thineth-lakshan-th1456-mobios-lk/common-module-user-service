import {
  BadRequestException,
  ConflictException,
  HttpStatus,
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
import { AuthenticatedPrincipal } from '../auth/guards/jwt-auth.guard';
import { ApiErrorException } from '../common/errors/api-error.exception';
import { DatabaseService } from '../database/database.service';
import {
  OBJECT_STORAGE,
  ObjectStoragePort,
} from '../storage/object-storage.interface';
import { CompleteProfileDto } from './dto/complete-profile.dto';
import { RegisterUserDto } from './dto/register-user.dto';
import { ResponseField, SortField } from './dto/search-users.dto';
import { ParsedSearchBody, ParsedSearchQuery } from './pipes/user-search.pipes';
import { ValidatedProfileImage } from './utils/image-validation.util';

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

interface SearchRow {
  id?: string;
  name?: string;
  email?: string;
  status?: string;
  created_at?: Date | string;
  updated_at?: Date | string;
}

const SORT_COLUMN_MAP: Record<SortField, string> = {
  id: 'u.id',
  name: 'u.name',
  createdAt: 'u.created_at',
  status: 'u.status',
};

const SELECT_COLUMN_MAP: Record<ResponseField, string> = {
  id: 'u.id',
  name: 'u.name',
  email: 'u.email',
  status: 'u.status',
  createdAt: 'u.created_at',
  updatedAt: 'u.updated_at',
};

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

const SOCIAL_OAUTH_PROVIDERS = ['google', 'apple', 'facebook'] as const;

@Injectable()
export class UsersService implements OnModuleInit {
  private readonly logger = new Logger(UsersService.name);
  private readonly queryTimeoutMs =
    Number(process.env.USER_DB_QUERY_TIMEOUT_MS) || 5_000;

  constructor(
    @Inject('AUTH_SERVICE') private readonly authClient: ClientProxy,
    private readonly db: DatabaseService,
    @Inject(OBJECT_STORAGE) private readonly objectStorage: ObjectStoragePort,
  ) { }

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
   * Executes paginated, filtered, and sorted user search with parameterized SQL.
   */
  async searchUsers(
    query: ParsedSearchQuery,
    body: ParsedSearchBody,
    correlationId: string,
  ) {
    const { whereSql, params } = this.buildWhereClause(body);
    const selectCols = body.fields
      .map((field) => SELECT_COLUMN_MAP[field])
      .join(', ');
    const orderBySql = query.sort
      .map((s) => `${SORT_COLUMN_MAP[s.field]} ${s.direction}`)
      .join(', ');

    const offset = (query.page - 1) * query.count;
    const dataParams = [...params, query.count, offset];
    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;

    const dataSql = `SELECT ${selectCols}
      FROM users u
      ${whereSql}
      ORDER BY ${orderBySql}
      LIMIT $${limitIdx} OFFSET $${offsetIdx}`;

    this.logger.log(
      `[correlationId=${correlationId}] Searching users page=${query.page} count=${query.count} totalMode=${query.totalMode}`,
    );

    const dataPromise = this.db.query<SearchRow>(
      dataSql,
      dataParams,
    );

    if (query.totalMode === 'none') {
      const dataResult = await dataPromise;
      return {
        success: true,
        message: 'Users retrieved successfully',
        data: dataResult.rows.map((row) => this.mapSearchRow(row, body.fields)),
        pagination: {
          page: query.page,
          count: query.count,
        },
      };
    }

    const countSql = `SELECT COUNT(*)::int AS total FROM users u ${whereSql}`;
    const countPromise = this.db.query<{ total: number }>(
      countSql,
      params,
    );

    const [dataResult, countResult] = await Promise.all([
      dataPromise,
      countPromise,
    ]);
    const total = Number(countResult.rows[0]?.total ?? 0);
    const pages = Math.ceil(total / query.count);

    return {
      success: true,
      message: 'Users retrieved successfully',
      data: dataResult.rows.map((row) => this.mapSearchRow(row, body.fields)),
      pagination: {
        page: query.page,
        count: query.count,
        total,
        pages,
      },
    };
  }

  private buildWhereClause(body: ParsedSearchBody): {
    whereSql: string;
    params: unknown[];
  } {
    const clauses: string[] = [];
    const params: unknown[] = [];

    const addParam = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };

    if (body.search?.name !== undefined) {
      const p = addParam(`%${escapeLikePattern(body.search.name)}%`);
      clauses.push(`u.name ILIKE ${p} ESCAPE '\\'`);
    }

    if (body.search?.email !== undefined) {
      const p = addParam(body.search.email);
      clauses.push(`u.email = ${p}`);
    }

    const f = body.filters;
    if (f) {
      if (f.status !== undefined) {
        const p = addParam(f.status);
        clauses.push(`u.status = ANY(${p}::text[])`);
      }

      if (f.name?.startsWith !== undefined) {
        const p = addParam(`${escapeLikePattern(f.name.startsWith)}%`);
        clauses.push(`u.name ILIKE ${p} ESCAPE '\\'`);
      }
      if (f.name?.exact !== undefined) {
        const p = addParam(f.name.exact);
        clauses.push(`LOWER(u.name) = LOWER(${p})`);
      }
      if (f.name?.contains !== undefined) {
        const p = addParam(`%${escapeLikePattern(f.name.contains)}%`);
        clauses.push(`u.name ILIKE ${p} ESCAPE '\\'`);
      }

      if (f.email?.exact !== undefined) {
        const p = addParam(f.email.exact);
        clauses.push(`u.email = ${p}`);
      }
      if (f.email?.contains !== undefined) {
        const p = addParam(`%${escapeLikePattern(f.email.contains)}%`);
        clauses.push(`u.email ILIKE ${p} ESCAPE '\\'`);
      }

      this.appendDateClauses('u.created_at', f.createdAt, clauses, addParam);
      this.appendDateClauses('u.updated_at', f.updatedAt, clauses, addParam);

      if (f.deletedAt !== undefined) {
        clauses.push(
          f.deletedAt.isMissing
            ? 'u.deleted_at IS NULL'
            : 'u.deleted_at IS NOT NULL',
        );
      }
    }

    // Exclude soft-deleted (status = 'DELETED') accounts by default unless caller explicitly
    // filters by status or deletedAt.
    if (f?.status === undefined && f?.deletedAt === undefined) {
      clauses.push("u.status <> 'DELETED'");
    }

    const whereSql =
      clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return { whereSql, params };
  }

  private appendDateClauses(
    column: string,
    dateFilter: { from?: string; to?: string; eq?: string } | undefined,
    clauses: string[],
    addParam: (value: unknown) => string,
  ): void {
    if (!dateFilter) {
      return;
    }
    if (dateFilter.eq !== undefined) {
      clauses.push(`${column} = ${addParam(dateFilter.eq)}::timestamptz`);
    }
    if (dateFilter.from !== undefined) {
      clauses.push(`${column} >= ${addParam(dateFilter.from)}::timestamptz`);
    }
    if (dateFilter.to !== undefined) {
      clauses.push(`${column} <= ${addParam(dateFilter.to)}::timestamptz`);
    }
  }

  private mapSearchRow(
    row: SearchRow,
    fields: ResponseField[],
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const field of fields) {
      switch (field) {
        case 'id':
          out.id = row.id;
          break;
        case 'name':
          out.name = row.name;
          break;
        case 'email':
          out.email = row.email;
          break;
        case 'status':
          out.status = row.status;
          break;
        case 'createdAt':
          out.createdAt = this.toIsoString(row.created_at);
          break;
        case 'updatedAt':
          out.updatedAt = this.toIsoString(row.updated_at);
          break;
      }
    }
    return out;
  }

  private toIsoString(value: Date | string | undefined): string | undefined {
    if (value === undefined || value === null) {
      return undefined;
    }
    if (value instanceof Date) {
      return value.toISOString();
    }
    return new Date(value).toISOString();
  }

  private assertValidDob(rawDob: string): string {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(rawDob);
    if (!match) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'dob must be a valid date in YYYY-MM-DD format',
        [{ field: 'dob', code: 'VALIDATION_ERROR', message: 'Invalid date format' }],
      );
    }

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    if (
      parsed.getUTCFullYear() !== year ||
      parsed.getUTCMonth() + 1 !== month ||
      parsed.getUTCDate() !== day
    ) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'dob must be a valid calendar date',
        [{ field: 'dob', code: 'VALIDATION_ERROR', message: 'Invalid calendar date' }],
      );
    }

    const todayIso = new Date().toISOString().slice(0, 10);
    if (rawDob > todayIso) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'dob cannot be in the future',
        [{ field: 'dob', code: 'VALIDATION_ERROR', message: 'Date cannot be in the future' }],
      );
    }

    return rawDob;
  }

  /**
   * Completes onboarding profile fields for an eligible verified Social OAuth user.
   */
  async completeProfile(
    principal: AuthenticatedPrincipal,
    dto: CompleteProfileDto,
    correlationId: string,
  ) {
    const userId = principal.sub;
    const dob = this.assertValidDob(dto.dob.trim());
    const normalizedEmail = dto.email.trim().toLowerCase();
    const mobileNumber = dto.mobile_number.trim();

    const provider = principal.provider?.trim().toLowerCase();
    if (
      !provider ||
      !(SOCIAL_OAUTH_PROVIDERS as readonly string[]).includes(provider)
    ) {
      throw new ApiErrorException(
        HttpStatus.FORBIDDEN,
        'OAUTH_PROVIDER_NOT_ELIGIBLE',
        'Profile completion is only available for eligible social OAuth accounts',
      );
    }

    if (principal.emailVerified !== true) {
      throw new ApiErrorException(
        HttpStatus.FORBIDDEN,
        'EMAIL_NOT_VERIFIED',
        'A verified provider email is required to complete profile',
      );
    }

    try {
      const updated = await this.db.withTransaction(async (client) => {
        const userRes = await client.query<{
          id: string;
          email: string;
          status: string;
          profile_completed: boolean;
        }>(
          `SELECT id, email, status, profile_completed
           FROM users
           WHERE id = $1
           FOR UPDATE`,
          [userId],
        );

        const userRow = userRes.rows[0];
        if (!userRow) {
          throw new ApiErrorException(
            HttpStatus.NOT_FOUND,
            'USER_NOT_FOUND',
            'Authenticated user profile was not found',
          );
        }

        if (userRow.profile_completed) {
          throw new ApiErrorException(
            HttpStatus.CONFLICT,
            'PROFILE_ALREADY_COMPLETED',
            'User profile has already been completed',
          );
        }

        if (userRow.status !== 'ACTIVE') {
          throw new ApiErrorException(
            HttpStatus.CONFLICT,
            'INVALID_ACCOUNT_STATE',
            `Profile cannot be completed when account status is ${userRow.status}`,
          );
        }

        const emailConflict = await client.query<{ id: string }>(
          `SELECT id
           FROM users
           WHERE LOWER(email) = LOWER($1) AND id <> $2
           LIMIT 1`,
          [normalizedEmail, userId],
        );
        if (emailConflict.rows.length > 0) {
          throw new ApiErrorException(
            HttpStatus.CONFLICT,
            'EMAIL_ALREADY_EXISTS',
            'Email address is already associated with another account',
            [{ field: 'email', code: 'EMAIL_ALREADY_EXISTS', message: 'Email already in use' }],
          );
        }

        const authoritativeEmail = userRow.email.trim().toLowerCase();
        const trustedTokenEmail = principal.email?.trim().toLowerCase();
        if (
          normalizedEmail !== authoritativeEmail ||
          (trustedTokenEmail && normalizedEmail !== trustedTokenEmail)
        ) {
          throw new ApiErrorException(
            HttpStatus.CONFLICT,
            'EMAIL_CHANGE_VERIFICATION_REQUIRED',
            'Submitted email must match your verified account email; changing email without verified email delivery is not permitted',
            [
              {
                field: 'email',
                code: 'EMAIL_CHANGE_VERIFICATION_REQUIRED',
                message: 'Email cannot be replaced without verified ownership',
              },
            ],
          );
        }

        const mobileConflict = await client.query<{ id: string }>(
          `SELECT id
           FROM users
           WHERE mobile_number = $1 AND id <> $2
           LIMIT 1`,
          [mobileNumber, userId],
        );
        if (mobileConflict.rows.length > 0) {
          throw new ApiErrorException(
            HttpStatus.CONFLICT,
            'MOBILE_NUMBER_ALREADY_EXISTS',
            'Mobile number is already associated with another account',
            [
              {
                field: 'mobile_number',
                code: 'MOBILE_NUMBER_ALREADY_EXISTS',
                message: 'Mobile number already in use',
              },
            ],
          );
        }

        const res = await client.query<{
          id: string;
          email: string;
          gender: string;
          dob: string;
          mobile_number: string;
          profile_completed: boolean;
          profile_completed_at: Date | string;
        }>(
          `UPDATE users
           SET gender = $2,
               dob = $3::date,
               mobile_number = $4,
               profile_completed = TRUE,
               profile_completed_at = COALESCE(profile_completed_at, NOW()),
               updated_at = NOW(),
               version = version + 1
           WHERE id = $1
           RETURNING id, email, gender, dob::text AS dob, mobile_number, profile_completed, profile_completed_at`,
          [userId, dto.gender, dob, mobileNumber],
        );
        return res.rows[0];
      });

      this.logger.log(
        `[correlationId=${correlationId}] Completed profile for user=${updated.id}`,
      );

      return {
        success: true,
        message: 'Profile completed successfully',
        data: {
          userId: updated.id,
          email: updated.email,
          gender: updated.gender,
          dob: updated.dob,
          mobile_number: updated.mobile_number,
          profile_completed: updated.profile_completed,
          profile_completed_at: this.toIsoString(updated.profile_completed_at),
        },
      };
    } catch (error) {
      if (error instanceof ApiErrorException) {
        throw error;
      }

      const pgErr = error as { code?: string; constraint?: string };
      if (pgErr?.code === '23505') {
        if (pgErr.constraint === 'uq_users_mobile_number') {
          throw new ApiErrorException(
            HttpStatus.CONFLICT,
            'MOBILE_NUMBER_ALREADY_EXISTS',
            'Mobile number is already associated with another account',
          );
        }
        if (
          pgErr.constraint === 'users_email_key' ||
          pgErr.constraint === 'uq_users_email_lower'
        ) {
          throw new ApiErrorException(
            HttpStatus.CONFLICT,
            'EMAIL_ALREADY_EXISTS',
            'Email address is already associated with another account',
          );
        }
      }

      throw error;
    }
  }

  /**
   * Uploads a validated profile picture, updates PostgreSQL atomically,
   * and deletes any previous object only after the transaction commits.
   */
  async updateProfilePicture(
    userId: string,
    validatedImage: ValidatedProfileImage,
    correlationId = 'none',
  ) {
    const existingCheck = await this.db.query<{ id: string; status: string }>(
      `SELECT id, status
       FROM users
       WHERE id = $1
       LIMIT 1`,
      [userId],
    );
    const existingUser = existingCheck.rows[0];
    if (!existingUser) {
      throw new ApiErrorException(
        HttpStatus.NOT_FOUND,
        'USER_NOT_FOUND',
        'Authenticated user profile was not found',
      );
    }
    if (existingUser.status !== 'ACTIVE') {
      throw new ApiErrorException(
        HttpStatus.CONFLICT,
        'INVALID_ACCOUNT_STATE',
        `Profile picture cannot be updated when account status is ${existingUser.status}`,
      );
    }

    const newKey = `users/${userId}/${randomUUID()}.${validatedImage.extension}`;
    const uploaded = await this.objectStorage.uploadObject({
      key: newKey,
      body: validatedImage.buffer,
      contentType: validatedImage.contentType,
      cacheControl: 'public, max-age=31536000',
    });

    let previousKey: string | null = null;
    let updatedRow: {
      id: string;
      profile_picture_url: string;
      profile_picture_key: string;
      profile_picture_updated_at: Date | string;
    };

    try {
      const txResult = await this.db.withTransaction(async (client) => {
        const lockedRes = await client.query<{
          id: string;
          status: string;
          profile_picture_key: string | null;
        }>(
          `SELECT id, status, profile_picture_key
           FROM users
           WHERE id = $1
           FOR UPDATE`,
          [userId],
        );
        const lockedUser = lockedRes.rows[0];
        if (!lockedUser) {
          throw new ApiErrorException(
            HttpStatus.NOT_FOUND,
            'USER_NOT_FOUND',
            'Authenticated user profile was not found',
          );
        }
        if (lockedUser.status !== 'ACTIVE') {
          throw new ApiErrorException(
            HttpStatus.CONFLICT,
            'INVALID_ACCOUNT_STATE',
            `Profile picture cannot be updated when account status is ${lockedUser.status}`,
          );
        }

        const updateRes = await client.query<{
          id: string;
          profile_picture_url: string;
          profile_picture_key: string;
          profile_picture_updated_at: Date | string;
        }>(
          `UPDATE users
           SET profile_picture_url = $2,
               profile_picture_key = $3,
               profile_picture_updated_at = NOW(),
               updated_at = NOW(),
               version = version + 1
           WHERE id = $1
           RETURNING id, profile_picture_url, profile_picture_key, profile_picture_updated_at`,
          [userId, uploaded.url, uploaded.key],
        );

        return {
          previousKey: lockedUser.profile_picture_key,
          updated: updateRes.rows[0],
        };
      });

      previousKey = txResult.previousKey;
      updatedRow = txResult.updated;
    } catch (error) {
      try {
        await this.objectStorage.deleteObject(uploaded.key);
      } catch (cleanupError) {
        const safeErrName =
          cleanupError instanceof Error
            ? cleanupError.name
            : 'UnknownCleanupError';
        this.logger.error(
          `[correlationId=${correlationId}] Failed to compensate uploaded object key=${uploaded.key} for user=${userId} error=${safeErrName}`,
        );
      }
      throw error;
    }

    if (previousKey && previousKey !== uploaded.key) {
      try {
        await this.objectStorage.deleteObject(previousKey);
      } catch (cleanupError) {
        const safeErrName =
          cleanupError instanceof Error
            ? cleanupError.name
            : 'UnknownCleanupError';
        this.logger.warn(
          `[correlationId=${correlationId}] Failed to delete previous profile picture key=${previousKey} for user=${userId} error=${safeErrName}`,
        );
      }
    }

    this.logger.log(
      `[correlationId=${correlationId}] Updated profile picture key=${updatedRow.profile_picture_key} for user=${updatedRow.id}`,
    );

    return {
      success: true,
      message: 'Profile picture updated successfully',
      data: {
        userId: updatedRow.id,
        profile_picture_url: updatedRow.profile_picture_url,
        profile_picture_key: updatedRow.profile_picture_key,
        profile_picture_updated_at: this.toIsoString(
          updatedRow.profile_picture_updated_at,
        ),
      },
    };
  }
}
