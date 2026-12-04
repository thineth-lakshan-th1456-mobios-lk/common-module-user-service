import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Pool } from 'pg';
import { DatabaseService } from '../src/database/database.service';
import { AccountPolicyConfig } from '../src/users/config/account-policy.config';
import { ALLOWED_STATUS_VALUES } from '../src/users/dto/search-users.dto';
import { ParseUserSearchBodyPipe } from '../src/users/pipes/user-search.pipes';

const runLivePg = process.env.RUN_PG_TESTS === 'true';
const describePg = runLivePg ? describe : describe.skip;

describe('REQ-15 Phase 1 — AccountPolicyConfig & Search Status DTO', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('accepts valid soft_delete and hard_delete policies without requiring SAGA_STATUS_TOKEN_SECRET', async () => {
    process.env.ACCOUNT_DELETE_POLICY = 'soft_delete';
    delete process.env.SAGA_STATUS_TOKEN_SECRET;

    const moduleRef = await Test.createTestingModule({
      providers: [AccountPolicyConfig],
    }).compile();

    const config = moduleRef.get(AccountPolicyConfig);
    expect(config.getDeletePolicy()).toBe('soft_delete');

    expect(AccountPolicyConfig.validateDeletePolicy(' hard_delete ')).toBe(
      'hard_delete',
    );
  });

  it('fails fast on startup when ACCOUNT_DELETE_POLICY is missing or invalid', async () => {
    delete process.env.ACCOUNT_DELETE_POLICY;

    await expect(
      Test.createTestingModule({
        providers: [AccountPolicyConfig],
      }).compile(),
    ).rejects.toThrow(/ACCOUNT_DELETE_POLICY/);

    process.env.ACCOUNT_DELETE_POLICY = 'archive_delete';
    expect(() =>
      AccountPolicyConfig.validateDeletePolicy(
        process.env.ACCOUNT_DELETE_POLICY,
      ),
    ).toThrow(/ACCOUNT_DELETE_POLICY/);
  });

  it('includes all required lifecycle statuses in ALLOWED_STATUS_VALUES while preserving existing ones', () => {
    expect(ALLOWED_STATUS_VALUES).toEqual([
      'ACTIVE',
      'PENDING',
      'SUSPENDED',
      'PENDING_DEACTIVATION',
      'DEACTIVATED',
      'PENDING_DELETION',
      'PENDING_REACTIVATION',
      'DELETED',
    ]);

    const pipe = new ParseUserSearchBodyPipe();
    const parsed = pipe.transform({
      filters: {
        status: [
          'ACTIVE',
          'PENDING',
          'SUSPENDED',
          'PENDING_DEACTIVATION',
          'DEACTIVATED',
          'PENDING_DELETION',
          'PENDING_REACTIVATION',
          'DELETED',
        ],
      },
    });
    expect(parsed.filters?.status).toHaveLength(8);

    expect(() =>
      pipe.transform({ filters: { status: ['UNKNOWN'] } }),
    ).toThrow();
  });

  it('002_add_account_lifecycle_and_sagas.sql defines required tables, constraints, and no FK to users', () => {
    const sqlPath = join(
      __dirname,
      '..',
      'src',
      'database',
      'migrations',
      '002_add_account_lifecycle_and_sagas.sql',
    );
    const sql = readFileSync(sqlPath, 'utf8');

    expect(sql).toContain('chk_users_status');
    expect(sql).toContain("'DEACTIVATED', 'PENDING_DELETION', 'DELETED'");
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS account_sagas');
    expect(sql).toContain('saga_generation BIGINT NOT NULL');
    expect(sql).toContain('CONSTRAINT uq_account_sagas_user_generation');
    expect(sql).toContain('uq_account_sagas_active_user');
    expect(sql).toContain('uq_account_sagas_scoped_idempotency');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS processed_events');
    expect(sql).not.toMatch(/REFERENCES\s+users/i);

    const sql003 = readFileSync(
      join(
        __dirname,
        '..',
        'src',
        'database',
        'migrations',
        '003_fix_account_saga_active_state_index.sql',
      ),
      'utf8',
    );
    expect(sql003).toContain("'HARD_DELETE_FINALIZE_FAILED_RECOVERABLE'");
    expect(sql003).toContain("'TIMED_OUT_REQUIRES_OPS'");
    expect(sql003).toContain('RAISE EXCEPTION');
    expect(sql003).toContain('DROP INDEX IF EXISTS uq_account_sagas_active_user');
    expect(sql003).toContain('ADD COLUMN IF NOT EXISTS leased_until TIMESTAMPTZ NULL');
    expect(sql003).toContain('ADD COLUMN IF NOT EXISTS lease_owner TEXT NULL');

    const sql004 = readFileSync(
      join(
        __dirname,
        '..',
        'src',
        'database',
        'migrations',
        '004_add_account_reactivation_support.sql',
      ),
      'utf8',
    );
    expect(sql004).toContain('ADD COLUMN IF NOT EXISTS reactivated_at TIMESTAMPTZ NULL');
    expect(sql004).toContain("'PENDING_REACTIVATION'");
    expect(sql004).toContain('ADD COLUMN IF NOT EXISTS reason_code TEXT NULL');
    expect(sql004).toContain("'REACTIVATE'");
  });
});

describePg('REQ-15 Phase 1 — User Service PostgreSQL Migration 002 Validation', () => {
  const pgHost = process.env.PG_HOST || 'localhost';
  const adminUrl =
    process.env.PG_ADMIN_DATABASE_URL ||
    `postgresql://app:app@${pgHost}:5432/postgres`;
  const testDbName = `user_db_phase1_test_${Date.now()}`;
  const testDbUrl =
    process.env.TEST_USER_DATABASE_URL ||
    `postgresql://app:app@${pgHost}:5432/${testDbName}`;

  let adminPool: Pool;
  let db: DatabaseService;
  const originalDbUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl });
    await adminPool.query(`CREATE DATABASE ${testDbName}`);
    process.env.DATABASE_URL = testDbUrl;

    // Seed pre-002 schema + existing user/outbox records before running 002 migration
    const seedPool = new Pool({ connectionString: testDbUrl });
    try {
      await seedPool.query(`
        CREATE TABLE users (
          id UUID PRIMARY KEY,
          name TEXT NOT NULL,
          email TEXT UNIQUE NOT NULL,
          credential_id UUID NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE outbox (
          id UUID PRIMARY KEY,
          event_type TEXT NOT NULL,
          payload JSONB NOT NULL,
          status TEXT NOT NULL DEFAULT 'PENDING',
          attempts INT NOT NULL DEFAULT 0,
          last_error TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          processed_at TIMESTAMPTZ
        );
        CREATE TABLE schema_migrations (
          version TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      const mig001 = readFileSync(
        join(
          __dirname,
          '..',
          'src',
          'database',
          'migrations',
          '001_add_user_search_columns_and_indexes.sql',
        ),
        'utf8',
      );
      await seedPool.query(mig001);
      await seedPool.query(
        `INSERT INTO schema_migrations (version) VALUES ('001_add_user_search_columns_and_indexes.sql')`,
      );
      await seedPool.query(
        `INSERT INTO users (id, name, email, credential_id, status)
         VALUES ($1, 'Existing Active', 'existing-active@example.com', $2, 'ACTIVE'),
                ($3, 'Existing Suspended', 'existing-susp@example.com', $4, 'SUSPENDED')`,
        [randomUUID(), randomUUID(), randomUUID(), randomUUID()],
      );
      await seedPool.query(
        `INSERT INTO outbox (id, event_type, payload, status)
         VALUES ($1, 'delete_credentials', '{"email":"old@example.com"}'::jsonb, 'PROCESSED')`,
        [randomUUID()],
      );
    } finally {
      await seedPool.end();
    }

    db = new DatabaseService();
    await db.onModuleInit();
  });

  afterAll(async () => {
    if (db) {
      await db.onModuleDestroy();
    }
    process.env.DATABASE_URL = originalDbUrl;
    if (adminPool) {
      await adminPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [testDbName],
      );
      await adminPool.query(`DROP DATABASE IF EXISTS ${testDbName}`);
      await adminPool.end();
    }
  });

  it('registers 002 migration, preserves existing data, enforces new statuses & Saga constraints, and survives hard delete', async () => {
    const migRes = await db.query<{ version: string }>(
      `SELECT version FROM schema_migrations WHERE version = '002_add_account_lifecycle_and_sagas.sql'`,
    );
    expect(migRes.rows).toHaveLength(1);

    const existingUsers = await db.query<{ status: string }>(
      `SELECT status FROM users ORDER BY email ASC`,
    );
    expect(existingUsers.rows.map((r) => r.status)).toEqual([
      'ACTIVE',
      'SUSPENDED',
    ]);

    const existingOutbox = await db.query<{
      status: string;
      max_attempts: number;
    }>(`SELECT status, max_attempts FROM outbox`);
    expect(existingOutbox.rows[0]).toEqual({
      status: 'PROCESSED',
      max_attempts: 5,
    });

    const userId = randomUUID();
    const adminId = randomUUID();
    await db.query(
      `INSERT INTO users (id, name, email, credential_id, status, deactivated_at)
       VALUES ($1, 'Lifecycle User', 'lifecycle@example.com', $2, 'DEACTIVATED', NOW())`,
      [userId, randomUUID()],
    );

    const saga1 = randomUUID();
    await db.query(
      `INSERT INTO account_sagas (
        id, user_id, saga_generation, saga_type, policy, state,
        previous_user_status, previous_credential_status, initiated_by,
        correlation_id, idempotency_key, request_hash, expires_at
      ) VALUES ($1, $2, 1, 'HARD_DELETE', 'hard_delete', 'AUTH_PREPARE_SENT',
        'DEACTIVATED', 'DEACTIVATED', $3, 'corr-1', 'key-1', 'hash-1', NOW() + INTERVAL '5 minutes')`,
      [saga1, userId, adminId],
    );

    // Active Saga partial unique index blocks second non-terminal Saga for same user
    await expect(
      db.query(
        `INSERT INTO account_sagas (
          id, user_id, saga_generation, saga_type, policy, state,
          previous_user_status, initiated_by, correlation_id, expires_at
        ) VALUES ($1, $2, 2, 'DEACTIVATE', 'soft_delete', 'AUTH_COMMAND_SENT',
          'DEACTIVATED', $3, 'corr-2', NOW() + INTERVAL '5 minutes')`,
        [randomUUID(), userId, adminId],
      ),
    ).rejects.toThrow(/uq_account_sagas_active_user/);

    // Scoped idempotency blocks duplicate (initiated_by, user_id, idempotency_key) even if previous Saga is marked COMPLETED
    await db.query(
      `UPDATE account_sagas SET state = 'COMPLETED', completed_at = NOW() WHERE id = $1`,
      [saga1],
    );

    await expect(
      db.query(
        `INSERT INTO account_sagas (
          id, user_id, saga_generation, saga_type, policy, state,
          previous_user_status, initiated_by, correlation_id, idempotency_key, expires_at
        ) VALUES ($1, $2, 2, 'HARD_DELETE', 'hard_delete', 'STARTED',
          'DEACTIVATED', $3, 'corr-2', 'key-1', NOW() + INTERVAL '5 minutes')`,
        [randomUUID(), userId, adminId],
      ),
    ).rejects.toThrow(/uq_account_sagas_scoped_idempotency/);

    // Different initiator with same idempotency_key + NULL idempotency_keys are allowed
    await db.query(
      `INSERT INTO account_sagas (
        id, user_id, saga_generation, saga_type, policy, state,
        previous_user_status, initiated_by, correlation_id, idempotency_key, expires_at
      ) VALUES ($1, $2, 2, 'HARD_DELETE', 'hard_delete', 'COMPLETED',
        'DEACTIVATED', $3, 'corr-3', 'key-1', NOW() + INTERVAL '5 minutes')`,
      [randomUUID(), userId, randomUUID()],
    );

    // Monotonic (user_id, saga_generation) unique constraint rejects reused generation
    await expect(
      db.query(
        `INSERT INTO account_sagas (
          id, user_id, saga_generation, saga_type, policy, state,
          previous_user_status, initiated_by, correlation_id, expires_at
        ) VALUES ($1, $2, 2, 'DEACTIVATE', 'soft_delete', 'COMPLETED',
          'ACTIVE', $3, 'corr-4', NOW() + INTERVAL '5 minutes')`,
        [randomUUID(), userId, adminId],
      ),
    ).rejects.toThrow(/uq_account_sagas_user_generation/);

    // Hard delete removes users row without deleting account_sagas
    await db.query(`DELETE FROM users WHERE id = $1`, [userId]);
    const remainingSagas = await db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM account_sagas WHERE user_id = $1`,
      [userId],
    );
    expect(Number(remainingSagas.rows[0].count)).toBe(2);

    // Re-running migration SQL manually is safe/idempotent
    const mig002 = readFileSync(
      join(
        __dirname,
        '..',
        'src',
        'database',
        'migrations',
        '002_add_account_lifecycle_and_sagas.sql',
      ),
      'utf8',
    );
    await expect(db.query(mig002)).resolves.toBeDefined();
  });
});
