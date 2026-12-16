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
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { posix } from 'path';
import { firstValueFrom, timeout } from 'rxjs';
import { DataSource, Not, Repository } from 'typeorm';
import { AuthenticatedPrincipal } from '../common/guards/jwt-auth.guard';
import { ApiErrorException } from '../common/errors/api-error.exception';
import { DatabaseService } from '../database/database.service';
import {
  OBJECT_STORAGE,
  ObjectStoragePort,
} from '../storage/object-storage.interface';
import {
  OutboxEntity,
  ProcessedMessageEntity,
  UserEntity,
} from '../database/entities';
import { CompleteProfileDto } from '../dto/complete-profile.dto';
import { RegisterUserDto } from '../dto/register-user.dto';
import { ResponseField, SortField } from '../dto/search-users.dto';
import { UpdateMyProfileDto } from '../dto/update-my-profile.dto';
import { UserProfileDataDto } from '../dto/user-profile.dto';
import {
  ParsedSearchBody,
  ParsedSearchQuery,
} from '../common/pipes/user-search.pipes';
import { AccountVerificationService } from './account-verification.service';
import {
  NOTIFICATION_QUEUE_NAME,
  OutboxService,
  USER_REGISTERED_EVENT,
} from '../messaging/outbox/outbox.service';
import {
  ValidatedProfileImage,
  validateProfilePictureFilename,
} from '../utils/image-validation.util';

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
  mobileNumber: string | null;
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
  mobile_number?: string | null;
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
    @InjectRepository(UserEntity)
    private readonly userRepo: Repository<UserEntity>,
    @InjectRepository(OutboxEntity)
    private readonly outboxRepo: Repository<OutboxEntity>,
    @InjectDataSource()
    private readonly dataSource: DataSource,
    @Optional()
    private readonly accountVerification?: AccountVerificationService,
    @Optional()
    private readonly outboxService?: OutboxService,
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
    const dob = dto.dob ? this.assertValidDob(dto.dob.trim()) : null;
    const gender = dto.gender ?? null;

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

    const mobileNumber = dto.mobile_number?.trim() || null;
    const registrationChannel: 'email' | 'mobile' =
      dto.registrationChannel ?? (mobileNumber ? 'mobile' : 'email');
    const preparedVerification =
      this.accountVerification?.prepareRegistrationVerification({
        userId,
        email: normalizedEmail,
        mobileNumber,
        registrationChannel,
      });

    try {
      const savedUser = await this.dataSource.transaction(async (manager) => {
        if (dto.simulateUserFailure) {
          throw new Error('Simulated user_service database failure');
        }

        const user = manager.create(UserEntity, {
          id: userId,
          name: dto.name.trim(),
          email: normalizedEmail,
          credentialId: authResponse.credentialId,
          mobileNumber,
          gender,
          dob,
          profileCompleted: true,
          profileCompletedAt: new Date(),
          ...(preparedVerification?.fields ?? {}),
        });

        const saved = await manager.save(UserEntity, user);

        if (this.outboxService) {
          await this.enqueueUserRegisteredOutbox(manager, saved);
        }

        if (preparedVerification && this.accountVerification) {
          await this.accountVerification.dispatchPrepared(
            preparedVerification,
            undefined,
            manager,
            saved.name,
          );
        }

        return saved;
      });

      void this.outboxService?.triggerImmediateFlush();

      this.logger.log(`Registered user ${savedUser.id} (${savedUser.email})`);

      return {
        success: true,
        message: 'User registered and credentials created successfully',
        user: this.entityToProfileDto(savedUser),
      };
    } catch (localError) {
      this.logger.error(
        `User persistence failed for ${normalizedEmail}: ${(localError as Error).message}. Recording Outbox compensation...`,
      );

      const outboxId = randomUUID();
      await this.outboxRepo.insert({
        id: outboxId,
        eventType: 'delete_credentials',
        payload: {
          credentialId: authResponse.credentialId,
          email: normalizedEmail,
          idempotencyKey: `delete:${outboxId}`,
          simulateAuthPoison: dto.simulateAuthPoison ?? false,
        },
        status: 'PENDING',
      });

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
    const idempotencyKey = payload.idempotencyKey || `oauth-create:${userId}`;

    let createdNew = false;
    const txResult = await this.dataSource.transaction(async (manager) => {
      const cached = await manager.findOne(ProcessedMessageEntity, {
        where: { idempotencyKey },
      });

      if (cached) {
        return {
          ...(cached.response as unknown as CreateOAuthUserResult),
          idempotentReplay: true,
        };
      }

      const existing = await manager.findOne(UserEntity, {
        where: [{ email: normalizedEmail }, { id: userId }],
        select: { id: true },
      });

      let result: CreateOAuthUserResult;
      if (existing) {
        result = {
          success: false,
          message: `User already exists for ${normalizedEmail}`,
        };
      } else {
        const oauthVerificationFields =
          this.accountVerification?.prepareOAuthAutoVerification(
            payload.provider,
          ) ?? {};
        const saved = await manager.save(
          UserEntity,
          manager.create(UserEntity, {
            id: userId,
            name: displayName,
            email: normalizedEmail,
            credentialId,
            profileCompleted: false,
            profileCompletedAt: null,
            ...oauthVerificationFields,
          }),
        );

        if (this.outboxService) {
          await this.enqueueUserRegisteredOutbox(manager, saved);
        }
        createdNew = true;

        result = {
          success: true,
          message: 'OAuth user created successfully',
          user: this.entityToProfileDto(saved),
        };
      }

      await manager.save(
        ProcessedMessageEntity,
        manager.create(ProcessedMessageEntity, {
          idempotencyKey,
          action: 'create_oauth_user',
          response: result as unknown as Record<string, unknown>,
        }),
      );

      return result;
    });

    if (createdNew) {
      void this.outboxService?.triggerImmediateFlush();
    }

    return txResult;
  }

  private async enqueueUserRegisteredOutbox(
    manager: Parameters<OutboxService['enqueueWithManager']>[0],
    user: UserEntity,
  ): Promise<void> {
    if (!this.outboxService) {
      return;
    }

    const eventId = randomUUID();
    const correlationId = randomUUID();
    const loginUrl = process.env.FRONTEND_LOGIN_URL?.trim();

    const envelope = {
      eventId,
      eventType: USER_REGISTERED_EVENT,
      version: '1.0',
      timestamp: new Date().toISOString(),
      producer: 'user-service',
      correlationId,
      causationId: randomUUID(),
      idempotencyKey: `user-registered:${user.id}`,
      payload: {
        userId: user.id,
        channel: 'EMAIL' as const,
        to: user.email,
        name: user.name,
        ...(loginUrl ? { loginUrl } : {}),
      },
    };

    await this.outboxService.enqueueWithManager(manager, {
      eventType: USER_REGISTERED_EVENT,
      routingTarget: `queue:${NOTIFICATION_QUEUE_NAME}`,
      payload: envelope as unknown as Record<string, unknown>,
      correlationId,
      aggregateId: user.id,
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

    return this.dataSource.transaction(async (manager) => {
      const cached = await manager.findOne(ProcessedMessageEntity, {
        where: { idempotencyKey },
      });

      if (cached) {
        return {
          ...(cached.response as unknown as DeleteOAuthUserResult),
          idempotentReplay: true,
        };
      }

      const deleteRes = userId
        ? await manager.delete(UserEntity, { id: userId })
        : await manager.delete(UserEntity, { credentialId });
      const deletedCount = deleteRes.affected ?? 0;

      const result: DeleteOAuthUserResult = {
        success: true,
        message:
          deletedCount > 0
            ? `Rolled back OAuth user ${userId ?? credentialId}`
            : `No OAuth user present to roll back for ${userId ?? credentialId}`,
        deletedCount,
      };

      await manager.save(
        ProcessedMessageEntity,
        manager.create(ProcessedMessageEntity, {
          idempotencyKey,
          action: 'delete_oauth_user',
          response: result as unknown as Record<string, unknown>,
        }),
      );

      return result;
    });
  }

  /**
   * Retrieves the authenticated user's profile and completion status from PostgreSQL.
   */
  async getProfile(userId: string): Promise<UserProfileDto> {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User profile not found');
    }

    return this.entityToProfileDto(user);
  }

  /**
   * Retrieves the full public user profile (including profilePictureName,
   * never exposing profilePictureKey, profilePictureUrl, or sensitive internal fields).
   */
  async getProfileDetails(
    userId: string,
    options?: { excludeDeleted?: boolean },
  ): Promise<UserProfileDataDto> {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user || (options?.excludeDeleted && user.status === 'DELETED')) {
      throw new ApiErrorException(
        HttpStatus.NOT_FOUND,
        'USER_NOT_FOUND',
        'User profile not found',
      );
    }

    return this.toPublicProfileDataDto(user);
  }

  private toPublicProfileDataDto(user: UserEntity): UserProfileDataDto {
    const rawKey = user.profilePictureKey?.trim() || null;
    const profilePictureName = rawKey ? posix.basename(rawKey) || null : null;

    return {
      id: user.id,
      name: user.name,
      email: user.email,
      credentialId: user.credentialId,
      gender: user.gender ?? null,
      dob: user.dob ?? null,
      mobileNumber: user.mobileNumber ?? null,
      status: user.status,
      profileCompleted: user.profileCompleted,
      profileCompletedAt: user.profileCompletedAt
        ? new Date(user.profileCompletedAt).toISOString()
        : null,
      profilePictureName,
      createdAt:
        typeof user.createdAt === 'string'
          ? user.createdAt
          : new Date(user.createdAt).toISOString(),
      updatedAt:
        typeof user.updatedAt === 'string'
          ? user.updatedAt
          : new Date(user.updatedAt).toISOString(),
    };
  }

  /**
   * Partially updates the authenticated user's own general profile fields (name, gender, dob, mobileNumber)
   * only when the account exists and is ACTIVE.
   */
  async updateMyProfile(
    userId: string,
    dto: UpdateMyProfileDto,
    correlationId: string,
  ): Promise<UserProfileDataDto> {
    const hasName = dto.name !== undefined;
    const hasGender = dto.gender !== undefined;
    const hasDob = dto.dob !== undefined;
    const hasMobileNumber = dto.mobileNumber !== undefined;

    if (!hasName && !hasGender && !hasDob && !hasMobileNumber) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'At least one updatable profile field (name, gender, dob, mobileNumber) must be provided',
      );
    }

    const validatedDob = hasDob ? this.assertValidDob(dto.dob!.trim()) : undefined;
    const nextMobileNumber = hasMobileNumber ? dto.mobileNumber!.trim() : undefined;

    try {
      const updated = await this.dataSource.transaction(async (manager) => {
        const user = await manager.findOne(UserEntity, {
          where: { id: userId },
          lock: { mode: 'pessimistic_write' },
        });

        if (!user) {
          throw new ApiErrorException(
            HttpStatus.NOT_FOUND,
            'USER_NOT_FOUND',
            'Authenticated user profile was not found',
          );
        }

        if (user.status !== 'ACTIVE') {
          throw new ApiErrorException(
            HttpStatus.CONFLICT,
            'INVALID_ACCOUNT_STATE',
            `Account profile cannot be updated when status is ${user.status}`,
          );
        }

        if (hasMobileNumber && nextMobileNumber !== undefined) {
          const mobileConflict = await manager.findOne(UserEntity, {
            where: { mobileNumber: nextMobileNumber, id: Not(userId) },
            select: { id: true },
          });
          if (mobileConflict) {
            throw new ApiErrorException(
              HttpStatus.CONFLICT,
              'MOBILE_NUMBER_ALREADY_EXISTS',
              'Mobile number is already associated with another account',
            );
          }
          user.mobileNumber = nextMobileNumber;
        }

        if (hasName) {
          user.name = dto.name!.trim();
        }
        if (hasGender) {
          user.gender = dto.gender!;
        }
        if (hasDob && validatedDob !== undefined) {
          user.dob = validatedDob;
        }

        return manager.save(UserEntity, user);
      });

      this.logger.log(
        `[correlationId=${correlationId}] Updated general profile for user=${updated.id}`,
      );

      return this.toPublicProfileDataDto(updated);
    } catch (error) {
      const driverError = (
        error as { driverError?: { code?: string; constraint?: string } }
      )?.driverError;
      if (
        driverError?.code === '23505' &&
        driverError?.constraint === 'uq_users_mobile_number'
      ) {
        throw new ApiErrorException(
          HttpStatus.CONFLICT,
          'MOBILE_NUMBER_ALREADY_EXISTS',
          'Mobile number is already associated with another account',
        );
      }
      throw error;
    }
  }

  private entityToProfileDto(entity: UserEntity): UserProfileDto {
    return {
      id: entity.id,
      name: entity.name,
      email: entity.email,
      credentialId: entity.credentialId,
      mobileNumber: entity.mobileNumber ?? null,
      profileCompleted: entity.profileCompleted,
      profileCompletedAt: entity.profileCompletedAt
        ? new Date(entity.profileCompletedAt).toISOString()
        : null,
      createdAt:
        typeof entity.createdAt === 'string'
          ? entity.createdAt
          : new Date(entity.createdAt).toISOString(),
    };
  }

  private toProfileDto(row: UserRecord): UserProfileDto {
    return {
      id: row.id,
      name: row.name,
      email: row.email,
      credentialId: row.credential_id,
      mobileNumber: row.mobile_number ?? null,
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

    const dataPromise = this.db.query<SearchRow>(dataSql, dataParams);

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
    const countPromise = this.db.query<{ total: number }>(countSql, params);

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

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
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
        [
          {
            field: 'dob',
            code: 'VALIDATION_ERROR',
            message: 'Invalid date format',
          },
        ],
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
        [
          {
            field: 'dob',
            code: 'VALIDATION_ERROR',
            message: 'Invalid calendar date',
          },
        ],
      );
    }

    const todayIso = new Date().toISOString().slice(0, 10);
    if (rawDob > todayIso) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'dob cannot be in the future',
        [
          {
            field: 'dob',
            code: 'VALIDATION_ERROR',
            message: 'Date cannot be in the future',
          },
        ],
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
      const updated = await this.dataSource.transaction(async (manager) => {
        const userRow = await manager.findOne(UserEntity, {
          where: { id: userId },
          lock: { mode: 'pessimistic_write' },
        });

        if (!userRow) {
          throw new ApiErrorException(
            HttpStatus.NOT_FOUND,
            'USER_NOT_FOUND',
            'Authenticated user profile was not found',
          );
        }

        if (userRow.profileCompleted) {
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

        const emailConflict = await manager
          .createQueryBuilder(UserEntity, 'u')
          .select('u.id')
          .where('LOWER(u.email) = LOWER(:email) AND u.id <> :userId', {
            email: normalizedEmail,
            userId,
          })
          .getOne();
        if (emailConflict) {
          throw new ApiErrorException(
            HttpStatus.CONFLICT,
            'EMAIL_ALREADY_EXISTS',
            'Email address is already associated with another account',
            [
              {
                field: 'email',
                code: 'EMAIL_ALREADY_EXISTS',
                message: 'Email already in use',
              },
            ],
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

        const mobileConflict = await manager.findOne(UserEntity, {
          where: { mobileNumber, id: Not(userId) },
          select: { id: true },
        });
        if (mobileConflict) {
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

        userRow.gender = dto.gender;
        userRow.dob = dob;
        userRow.mobileNumber = mobileNumber;
        userRow.profileCompleted = true;
        userRow.profileCompletedAt = userRow.profileCompletedAt ?? new Date();
        userRow.version += 1;

        return manager.save(UserEntity, userRow);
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
          mobile_number: updated.mobileNumber,
          profile_completed: updated.profileCompleted,
          profile_completed_at: this.toIsoString(
            updated.profileCompletedAt ?? undefined,
          ),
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

    const newKey = `user-profile-pictures/${userId}/${randomUUID()}.${validatedImage.extension}`;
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
        profile_picture_updated_at: this.toIsoString(
          updatedRow.profile_picture_updated_at,
        ),
      },
    };
  }

  /**
   * Validates requested filename ownership against the authenticated user's stored profile_picture_key
   * and returns the object stream from configured storage without trusting client input for storage keys.
   */
  async getProfilePictureStream(
    userId: string,
    rawFilename: string,
    correlationId: string,
  ) {
    const validatedFilename = validateProfilePictureFilename(rawFilename);

    const user = await this.userRepo.findOne({
      where: { id: userId },
      select: {
        id: true,
        status: true,
        profilePictureKey: true,
      },
    });

    if (!user || user.status === 'DELETED' || !user.profilePictureKey) {
      throw new ApiErrorException(
        HttpStatus.NOT_FOUND,
        'PROFILE_PICTURE_NOT_FOUND',
        'Profile picture not found',
      );
    }

    const storedKey = user.profilePictureKey.trim();
    const storedFilename = posix.basename(storedKey);
    if (!storedKey || storedFilename !== validatedFilename) {
      throw new ApiErrorException(
        HttpStatus.NOT_FOUND,
        'PROFILE_PICTURE_NOT_FOUND',
        'Profile picture not found',
      );
    }

    this.logger.log(
      `[correlationId=${correlationId}] Streaming profile picture for user=${userId}`,
    );

    return this.objectStorage.getObject(storedKey);
  }

  /**
   * Idempotently deletes the authenticated user's currently stored profile picture
   * from object storage and clears profile_picture_* columns in PostgreSQL.
   */
  async deleteMyProfilePicture(
    userId: string,
    correlationId = 'none',
  ): Promise<null> {
    const user = await this.userRepo.findOne({
      where: { id: userId },
      select: {
        id: true,
        status: true,
        profilePictureKey: true,
        profilePictureUrl: true,
        profilePictureUpdatedAt: true,
      },
    });

    if (!user || user.status === 'DELETED') {
      throw new ApiErrorException(
        HttpStatus.NOT_FOUND,
        'USER_NOT_FOUND',
        'Authenticated user profile was not found',
      );
    }

    const storedKey = user.profilePictureKey?.trim() || null;
    if (!storedKey) {
      this.logger.log(
        `[correlationId=${correlationId}] Delete profile picture no-op (none stored) for user=${userId}`,
      );
      return null;
    }

    try {
      await this.objectStorage.deleteObject(storedKey);
    } catch (storageError) {
      const safeErrName =
        storageError instanceof Error
          ? storageError.name
          : 'UnknownStorageError';
      this.logger.error(
        `[correlationId=${correlationId}] deleteMyProfilePicture storage deletion failed for user=${userId} error=${safeErrName}`,
      );
      if (storageError instanceof ApiErrorException) {
        throw storageError;
      }
      throw new ApiErrorException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'STORAGE_UNAVAILABLE',
        'Profile picture storage service is unavailable',
      );
    }

    try {
      await this.db.withTransaction(async (client) => {
        await client.query(
          `UPDATE users
           SET profile_picture_url = NULL,
               profile_picture_key = NULL,
               profile_picture_updated_at = NULL,
               updated_at = NOW(),
               version = version + 1
           WHERE id = $1`,
          [userId],
        );
      });
    } catch (dbError) {
      const safeErrName =
        dbError instanceof Error ? dbError.name : 'UnknownDatabaseError';
      // Note: storage object was already deleted; DB reference remains stale until retried.
      this.logger.error(
        `[correlationId=${correlationId}] deleteMyProfilePicture storage object deleted but PostgreSQL metadata clear failed for user=${userId} error=${safeErrName}`,
      );
      throw new ApiErrorException(
        HttpStatus.INTERNAL_SERVER_ERROR,
        'PROFILE_PICTURE_DELETE_FAILED',
        'Failed to clear profile picture metadata',
      );
    }

    this.logger.log(
      `[correlationId=${correlationId}] Deleted profile picture for user=${userId}`,
    );

    return null;
  }

  /**
   * Looks up an active, non-deleted user by normalized E.164 mobile number
   * for auth_service forgot-password RPCs without exposing profile PII.
   */
  async findActiveUserByMobile(
    rawMobileNumber: string,
  ): Promise<{ found: boolean; userId?: string }> {
    const normalized =
      typeof rawMobileNumber === 'string' ? rawMobileNumber.trim() : '';
    if (!normalized || !/^\+[1-9]\d{6,14}$/.test(normalized)) {
      return { found: false };
    }

    const res = await this.db.query<{ id: string }>(
      `SELECT id
       FROM users
       WHERE mobile_number = $1
         AND status = 'ACTIVE'
         AND deleted_at IS NULL
       LIMIT 1`,
      [normalized],
    );

    const user = res.rows[0];
    if (!user) {
      return { found: false };
    }

    return { found: true, userId: user.id };
  }
}
