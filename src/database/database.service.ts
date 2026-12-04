import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';

@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DatabaseService.name);
  private readonly pool: Pool;

  constructor() {
    this.pool = new Pool({
      connectionString:
        process.env.DATABASE_URL || 'postgresql://app:app@localhost:5432/user_db',
    });
  }

  async onModuleInit() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        credential_id UUID NOT NULL,
        phone TEXT,
        profile_completed BOOLEAN NOT NULL DEFAULT TRUE,
        profile_completed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await this.pool.query(`
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS phone TEXT,
        ADD COLUMN IF NOT EXISTS profile_completed BOOLEAN NOT NULL DEFAULT TRUE,
        ADD COLUMN IF NOT EXISTS profile_completed_at TIMESTAMPTZ;
    `);

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS processed_messages (
        idempotency_key TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        response JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS outbox (
        id UUID PRIMARY KEY,
        event_type TEXT NOT NULL,
        payload JSONB NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        attempts INT NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        processed_at TIMESTAMPTZ
      );
    `);

    await this.runMigrations();

    this.logger.log('Connected to user_db and verified schema');
  }

  /**
   * Executes pending SQL migrations from the migrations directory in lexical order.
   */
  async runMigrations(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const migrationsDir = this.resolveMigrationsDir();
    if (!migrationsDir) {
      this.logger.warn('No migrations directory found; skipping SQL migrations');
      return;
    }

    const files = readdirSync(migrationsDir)
      .filter((file) => file.endsWith('.sql'))
      .sort();

    for (const file of files) {
      const existing = await this.pool.query<{ version: string }>(
        'SELECT version FROM schema_migrations WHERE version = $1',
        [file],
      );

      if (existing.rows.length > 0) {
        continue;
      }

      const sql = readFileSync(join(migrationsDir, file), 'utf8');
      await this.withTransaction(async (client) => {
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (version) VALUES ($1)',
          [file],
        );
      });
      this.logger.log(`Applied database migration: ${file}`);
    }
  }

  private resolveMigrationsDir(): string | null {
    const candidates = [
      join(__dirname, 'migrations'),
      join(process.cwd(), 'src', 'database', 'migrations'),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  /**
   * Executes a parameterized query with an optional bounded timeout in milliseconds.
   */
  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[],
    timeoutMs?: number,
  ): Promise<QueryResult<T>> {
    if (!timeoutMs || timeoutMs <= 0) {
      return this.pool.query<T>(text, params);
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.pool.query<T>(text, params),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Database query timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Executes a callback inside a PostgreSQL transaction.
   */
  async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}
