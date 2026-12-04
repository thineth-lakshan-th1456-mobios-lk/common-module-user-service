import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createPublicKey, generateKeyPairSync, randomUUID } from 'crypto';
import * as jwt from 'jsonwebtoken';
import * as request from 'supertest';
import { AuthClientModule } from '../src/auth/auth-client.module';
import { DatabaseService } from '../src/database/database.service';
import { OutboxService } from '../src/users/outbox.service';
import { UsersSearchController } from '../src/users/users-search.controller';
import { UsersController } from '../src/users/users.controller';
import { UsersService } from '../src/users/users.service';

const runLivePg = process.env.RUN_PG_TESTS === 'true';
const describePg = runLivePg ? describe : describe.skip;

describePg('User Search API — Live PostgreSQL Migration & Query Integration', () => {
  let app: INestApplication;
  let db: DatabaseService;

  const keys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const jwk = createPublicKey(keys.publicKey).export({ format: 'jwk' }) as {
    kty: string;
    n?: string;
    e?: string;
  };
  const originalFetch = global.fetch;

  const seedUserIds: string[] = [];

  function signAuthorizedToken() {
    return jwt.sign(
      {
        sub: randomUUID(),
        email: 'pgtester@example.com',
        jti: randomUUID(),
        permissions: ['user.read'],
      },
      keys.privateKey,
      {
        algorithm: 'RS256',
        keyid: 'pg-test-kid',
        expiresIn: '15m',
        issuer: 'auth-service',
        audience: 'rabbitmq-app',
      },
    );
  }

  beforeAll(async () => {
    process.env.AUTH_SERVICE_BASE_URL = 'http://auth.pgtest.local';
    process.env.INTROSPECTION_SERVICE_TOKEN = 'pg-test-secret';
    process.env.JWT_ISSUER = 'auth-service';
    process.env.JWT_AUDIENCE = 'rabbitmq-app';

    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/.well-known/jwks.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            keys: [{ ...jwk, use: 'sig', alg: 'RS256', kid: 'pg-test-kid' }],
          }),
        } as Response;
      }
      if (url.endsWith('/auth/tokens/introspect')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            active: true,
            permissions: ['user.read'],
          }),
        } as Response;
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const moduleRef = await Test.createTestingModule({
      imports: [AuthClientModule],
      controllers: [UsersController, UsersSearchController],
      providers: [
        DatabaseService,
        UsersService,
        { provide: OutboxService, useValue: {} },
        { provide: 'AUTH_SERVICE', useValue: { connect: jest.fn(), close: jest.fn() } },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();

    db = moduleRef.get(DatabaseService);

    // Seed synthetic non-prod users directly for verification
    const u1 = randomUUID();
    const u2 = randomUUID();
    seedUserIds.push(u1, u2);
    await db.query(
      `INSERT INTO users (id, name, email, credential_id, status)
       VALUES
         ($1, 'Pg Test Alice', $2, $3, 'ACTIVE'),
         ($4, 'Pg Test Bob', $5, $6, 'PENDING')`,
      [
        u1,
        `pg.alice.${u1}@example.test`,
        randomUUID(),
        u2,
        `pg.bob.${u2}@example.test`,
        randomUUID(),
      ],
    );
  });

  afterAll(async () => {
    if (db && seedUserIds.length > 0) {
      await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [
        seedUserIds,
      ]);
    }
    global.fetch = originalFetch;
    if (app) {
      await app.close();
    }
  });

  it('applies 001_add_user_search_columns_and_indexes.sql idempotently and enforces constraints & indexes', async () => {
    await db.runMigrations();

    const migrationRows = await db.query<{ version: string }>(
      `SELECT version FROM schema_migrations WHERE version = '001_add_user_search_columns_and_indexes.sql'`,
    );
    expect(migrationRows.rows).toHaveLength(1);

    const indexRows = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'users'`,
    );
    const indexNames = indexRows.rows.map((r) => r.indexname);
    expect(indexNames).toEqual(
      expect.arrayContaining([
        'idx_users_created_at_id',
        'idx_users_status_created_at_id',
        'idx_users_name_trgm',
        'idx_users_name_lower_pattern',
        'idx_users_id_not_deleted',
      ]),
    );

    await expect(
      db.query(
        `INSERT INTO users (id, name, email, credential_id, status)
         VALUES ($1, 'Invalid Status', $2, $3, 'UNKNOWN')`,
        [randomUUID(), `bad.${randomUUID()}@example.test`, randomUUID()],
      ),
    ).rejects.toThrow(/chk_users_status/);
  });

  it('executes real PostgreSQL paginated search, filtering, and sorting via POST /v1/users/search', async () => {
    const token = signAuthorizedToken();
    const res = await request(app.getHttpServer())
      .post('/v1/users/search?_page=1&_count=10&_sort=name')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Correlation-ID', 'pg-live-corr-1')
      .send({
        search: { name: 'Pg Test' },
        filters: { status: ['ACTIVE', 'PENDING'] },
        fields: ['id', 'name', 'email', 'status', 'createdAt'],
      })
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(res.body.data.length).toBeGreaterThanOrEqual(2);
    expect(res.body.data.map((u: { name: string }) => u.name)).toEqual([
      'Pg Test Alice',
      'Pg Test Bob',
    ]);
    expect(res.body.pagination.total).toBeGreaterThanOrEqual(2);
  });
});
