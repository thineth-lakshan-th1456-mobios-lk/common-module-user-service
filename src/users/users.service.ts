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
import { ResponseField, SortField } from './dto/search-users.dto';
import { OutboxRow } from './outbox.service';
import { ParsedSearchBody, ParsedSearchQuery } from './pipes/user-search.pipes';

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

@Injectable()
export class UsersService implements OnModuleInit {
  private readonly logger = new Logger(UsersService.name);
  private readonly queryTimeoutMs =
    Number(process.env.USER_DB_QUERY_TIMEOUT_MS) || 5_000;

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
      this.queryTimeoutMs,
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
      this.queryTimeoutMs,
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
