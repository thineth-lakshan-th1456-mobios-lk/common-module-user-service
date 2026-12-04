import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createPublicKey, generateKeyPairSync, randomUUID } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { Pool } from 'pg';
import * as request from 'supertest';
import { AuthClientModule } from '../src/auth/auth-client.module';
import { DatabaseService } from '../src/database/database.service';
import { OutboxService } from '../src/users/outbox.service';
import { UsersProfileController } from '../src/users/users-profile.controller';
import { UsersService } from '../src/users/users.service';

const runLivePg = process.env.RUN_PG_TESTS === 'true';
const describePg = runLivePg ? describe : describe.skip;

describe('REQ-16 Profile Completion API (POST /api/v1/users/profile/complete) — Security & Unit', () => {
  let app: INestApplication;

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
  const revokedJtis = new Set<string>();
  const authContextByUser = new Map<
    string,
    { provider?: string; emailVerified?: boolean }
  >();

  interface MemUser {
    id: string;
    name: string;
    email: string;
    credential_id: string;
    status: string;
    gender: string | null;
    dob: string | null;
    mobile_number: string | null;
    profile_completed: boolean;
    profile_completed_at: Date | null;
    version: number;
  }

  const users = new Map<string, MemUser>();

  function signJwt(
    sub: string,
    email = `${sub}@example.test`,
    jti = randomUUID(),
    expiresIn: string | number = '15m',
    extraClaims: Record<string, unknown> = {},
  ): string {
    return jwt.sign(
      { sub, email, jti, permissions: [], ...extraClaims },
      keys.privateKey,
      {
        algorithm: 'RS256',
        keyid: 'kid-profile-test',
        expiresIn: expiresIn as jwt.SignOptions['expiresIn'],
        issuer: 'auth-service',
        audience: 'rabbitmq-app',
      },
    );
  }

  const runQuery = async (sql: string, params: unknown[] = []) => {
    if (
      sql.includes('SELECT id, email, status, profile_completed') &&
      sql.includes('FROM users')
    ) {
      const [id] = params as [string];
      const row = users.get(id);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }

    if (sql.includes('WHERE LOWER(email) = LOWER($1) AND id <> $2')) {
      const [email, id] = params as [string, string];
      const conflict = Array.from(users.values()).find(
        (u) => u.email.toLowerCase() === email.toLowerCase() && u.id !== id,
      );
      return {
        rows: conflict ? [{ id: conflict.id }] : [],
        rowCount: conflict ? 1 : 0,
      };
    }

    if (sql.includes('WHERE mobile_number = $1 AND id <> $2')) {
      const [mobile, id] = params as [string, string];
      const conflict = Array.from(users.values()).find(
        (u) => u.mobile_number === mobile && u.id !== id,
      );
      return {
        rows: conflict ? [{ id: conflict.id }] : [],
        rowCount: conflict ? 1 : 0,
      };
    }

    if (sql.includes('UPDATE users') && sql.includes('SET gender = $2')) {
      const [id, gender, dob, mobile] = params as [
        string,
        string,
        string,
        string,
      ];
      const existing = users.get(id);
      if (!existing) {
        return { rows: [], rowCount: 0 };
      }
      existing.gender = gender;
      existing.dob = dob;
      existing.mobile_number = mobile;
      existing.profile_completed = true;
      existing.profile_completed_at =
        existing.profile_completed_at ?? new Date();
      existing.version += 1;
      return {
        rows: [
          {
            id: existing.id,
            email: existing.email,
            gender: existing.gender,
            dob: existing.dob,
            mobile_number: existing.mobile_number,
            profile_completed: existing.profile_completed,
            profile_completed_at: existing.profile_completed_at,
          },
        ],
        rowCount: 1,
      };
    }

    return { rows: [], rowCount: 0 };
  };

  const mockDb = {
    query: jest.fn(runQuery),
    withTransaction: jest.fn(
      async (fn: (c: { query: typeof runQuery }) => Promise<unknown>) =>
        fn({ query: runQuery }),
    ),
  };

  beforeAll(async () => {
    process.env.AUTH_SERVICE_BASE_URL = 'http://auth.unit.local';
    process.env.INTROSPECTION_SERVICE_TOKEN = 'unit-internal-secret';
    process.env.JWT_ISSUER = 'auth-service';
    process.env.JWT_AUDIENCE = 'rabbitmq-app';

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/.well-known/jwks.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            keys: [{ ...jwk, use: 'sig', alg: 'RS256', kid: 'kid-profile-test' }],
          }),
        } as Response;
      }
      if (url.endsWith('/auth/tokens/introspect')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { token?: string };
        const decoded = jwt.decode(body.token ?? '') as {
          sub: string;
          email?: string;
          jti: string;
          permissions?: string[];
        } | null;
        if (!decoded || revokedJtis.has(decoded.jti)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ active: false }),
          } as Response;
        }
        const ctx = authContextByUser.get(decoded.sub);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            active: true,
            sub: decoded.sub,
            email: decoded.email,
            jti: decoded.jti,
            permissions: decoded.permissions ?? [],
            tokenUse: 'access',
            provider: ctx?.provider,
            emailVerified: ctx?.emailVerified,
          }),
        } as Response;
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    const moduleRef = await Test.createTestingModule({
      imports: [AuthClientModule],
      controllers: [UsersProfileController],
      providers: [
        UsersService,
        { provide: DatabaseService, useValue: mockDb },
        { provide: OutboxService, useValue: {} },
        {
          provide: 'AUTH_SERVICE',
          useValue: { connect: jest.fn(), close: jest.fn() },
        },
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
  });

  beforeEach(() => {
    users.clear();
    revokedJtis.clear();
    authContextByUser.clear();
  });

  afterAll(async () => {
    global.fetch = originalFetch;
    await app.close();
  });

  it('completes profile for verified Google OAuth user and rejects repeated completion with 409', async () => {
    const userId = randomUUID();
    users.set(userId, {
      id: userId,
      name: 'Google OAuth User',
      email: 'oauth.user@example.com',
      credential_id: randomUUID(),
      status: 'ACTIVE',
      gender: null,
      dob: null,
      mobile_number: null,
      profile_completed: false,
      profile_completed_at: null,
      version: 1,
    });
    authContextByUser.set(userId, {
      provider: 'google',
      emailVerified: true,
    });

    const token = signJwt(userId, 'oauth.user@example.com');
    const res = await request(app.getHttpServer())
      .post('/api/v1/users/profile/complete')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Correlation-ID', 'corr-profile-1')
      .send({
        gender: 'female',
        dob: '1996-08-24',
        email: '  OAuth.User@Example.COM ',
        mobile_number: '+94771234567',
      })
      .expect(200);

    expect(res.headers['x-correlation-id']).toBe('corr-profile-1');
    expect(res.body).toMatchObject({
      success: true,
      message: 'Profile completed successfully',
      data: {
        userId,
        email: 'oauth.user@example.com',
        gender: 'FEMALE',
        dob: '1996-08-24',
        mobile_number: '+94771234567',
        profile_completed: true,
      },
    });
    expect(typeof res.body.data.profile_completed_at).toBe('string');

    // Repeated completion -> 409 PROFILE_ALREADY_COMPLETED
    const repeat = await request(app.getHttpServer())
      .post('/api/v1/users/profile/complete')
      .set('Authorization', `Bearer ${token}`)
      .send({
        gender: 'FEMALE',
        dob: '1996-08-24',
        email: 'oauth.user@example.com',
        mobile_number: '+94771234567',
      })
      .expect(409);
    expect(repeat.body.error.code).toBe('PROFILE_ALREADY_COMPLETED');
  });

  it('enforces OAuth provider eligibility: rejects local/password users, missing provider, and client spoofing', async () => {
    const localUserId = randomUUID();
    users.set(localUserId, {
      id: localUserId,
      name: 'Local Password User',
      email: 'local@example.com',
      credential_id: randomUUID(),
      status: 'ACTIVE',
      gender: null,
      dob: null,
      mobile_number: null,
      profile_completed: false,
      profile_completed_at: null,
      version: 1,
    });
    authContextByUser.set(localUserId, {
      provider: 'local',
      emailVerified: true,
    });

    const localToken = signJwt(localUserId, 'local@example.com');
    const localRes = await request(app.getHttpServer())
      .post('/api/v1/users/profile/complete')
      .set('Authorization', `Bearer ${localToken}`)
      .send({
        gender: 'MALE',
        dob: '1995-05-15',
        email: 'local@example.com',
        mobile_number: '+94771234567',
      })
      .expect(403);
    expect(localRes.body.error.code).toBe('OAUTH_PROVIDER_NOT_ELIGIBLE');

    // Client attempting to spoof provider in body -> 400
    await request(app.getHttpServer())
      .post('/api/v1/users/profile/complete')
      .set('Authorization', `Bearer ${localToken}`)
      .send({
        provider: 'google',
        gender: 'MALE',
        dob: '1995-05-15',
        email: 'local@example.com',
        mobile_number: '+94771234567',
      })
      .expect(400);

    // Existing legacy user / token with missing provider metadata -> 403
    const legacyId = randomUUID();
    authContextByUser.set(legacyId, {});
    const legacyToken = signJwt(legacyId, 'legacy@example.com');
    const legacyRes = await request(app.getHttpServer())
      .post('/api/v1/users/profile/complete')
      .set('Authorization', `Bearer ${legacyToken}`)
      .send({
        gender: 'MALE',
        dob: '1995-05-15',
        email: 'legacy@example.com',
        mobile_number: '+94771234567',
      })
      .expect(403);
    expect(legacyRes.body.error.code).toBe('OAUTH_PROVIDER_NOT_ELIGIBLE');
  });

  it('enforces email ownership & verification: rejects unverified email and arbitrary email replacement', async () => {
    const userId = randomUUID();
    users.set(userId, {
      id: userId,
      name: 'Google User',
      email: 'verified.owner@example.com',
      credential_id: randomUUID(),
      status: 'ACTIVE',
      gender: null,
      dob: null,
      mobile_number: null,
      profile_completed: false,
      profile_completed_at: null,
      version: 1,
    });

    // Unverified provider email -> 403 EMAIL_NOT_VERIFIED
    authContextByUser.set(userId, {
      provider: 'google',
      emailVerified: false,
    });
    const token = signJwt(userId, 'verified.owner@example.com');
    const unverifiedRes = await request(app.getHttpServer())
      .post('/api/v1/users/profile/complete')
      .set('Authorization', `Bearer ${token}`)
      .send({
        gender: 'MALE',
        dob: '1995-05-15',
        email: 'verified.owner@example.com',
        mobile_number: '+94771234567',
      })
      .expect(403);
    expect(unverifiedRes.body.error.code).toBe('EMAIL_NOT_VERIFIED');
    expect(users.get(userId)?.profile_completed).toBe(false);

    // Client cannot spoof email_verified in body -> 400
    await request(app.getHttpServer())
      .post('/api/v1/users/profile/complete')
      .set('Authorization', `Bearer ${token}`)
      .send({
        email_verified: true,
        gender: 'MALE',
        dob: '1995-05-15',
        email: 'verified.owner@example.com',
        mobile_number: '+94771234567',
      })
      .expect(400);

    // Verified provider, but submitted email differs from authoritative email -> 409
    authContextByUser.set(userId, {
      provider: 'google',
      emailVerified: true,
    });
    const changeRes = await request(app.getHttpServer())
      .post('/api/v1/users/profile/complete')
      .set('Authorization', `Bearer ${token}`)
      .send({
        gender: 'MALE',
        dob: '1995-05-15',
        email: 'attacker.arbitrary@example.com',
        mobile_number: '+94771234567',
      })
      .expect(409);
    expect(changeRes.body.error.code).toBe('EMAIL_CHANGE_VERIFICATION_REQUIRED');
    expect(users.get(userId)?.email).toBe('verified.owner@example.com');
    expect(users.get(userId)?.profile_completed).toBe(false);
  });

  it('rejects all non-ACTIVE lifecycle statuses with 409 INVALID_ACCOUNT_STATE', async () => {
    const blockedStatuses = [
      'PENDING',
      'SUSPENDED',
      'PENDING_DEACTIVATION',
      'DEACTIVATED',
      'PENDING_REACTIVATION',
      'PENDING_DELETION',
      'DELETED',
    ];

    for (const status of blockedStatuses) {
      const userId = randomUUID();
      users.set(userId, {
        id: userId,
        name: `User ${status}`,
        email: `${status.toLowerCase()}@example.com`,
        credential_id: randomUUID(),
        status,
        gender: null,
        dob: null,
        mobile_number: null,
        profile_completed: false,
        profile_completed_at: null,
        version: 1,
      });
      authContextByUser.set(userId, {
        provider: 'google',
        emailVerified: true,
      });

      const res = await request(app.getHttpServer())
        .post('/api/v1/users/profile/complete')
        .set(
          'Authorization',
          `Bearer ${signJwt(userId, `${status.toLowerCase()}@example.com`)}`,
        )
        .send({
          gender: 'OTHER',
          dob: '1994-04-12',
          email: `${status.toLowerCase()}@example.com`,
          mobile_number: '+94771234567',
        })
        .expect(409);
      expect(res.body.error.code).toBe('INVALID_ACCOUNT_STATE');
    }
  });

  it('rejects missing, invalid, expired, revoked, and reactivation tokens with 401', async () => {
    const userId = randomUUID();
    authContextByUser.set(userId, { provider: 'google', emailVerified: true });
    const payload = {
      gender: 'MALE',
      dob: '1995-01-10',
      email: 'a@example.com',
      mobile_number: '+94771234568',
    };

    await request(app.getHttpServer())
      .post('/api/v1/users/profile/complete')
      .send(payload)
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/v1/users/profile/complete')
      .set('Authorization', 'Bearer invalid.jwt.token')
      .send(payload)
      .expect(401);

    const expiredToken = signJwt(userId, 'a@example.com', randomUUID(), -10);
    await request(app.getHttpServer())
      .post('/api/v1/users/profile/complete')
      .set('Authorization', `Bearer ${expiredToken}`)
      .send(payload)
      .expect(401);

    const revokedJti = randomUUID();
    revokedJtis.add(revokedJti);
    const revokedToken = signJwt(userId, 'a@example.com', revokedJti);
    await request(app.getHttpServer())
      .post('/api/v1/users/profile/complete')
      .set('Authorization', `Bearer ${revokedToken}`)
      .send(payload)
      .expect(401);

    const reactToken = signJwt(userId, 'a@example.com', randomUUID(), '5m', {
      token_use: 'reactivation',
      scope: 'account:reactivate',
    });
    await request(app.getHttpServer())
      .post('/api/v1/users/profile/complete')
      .set('Authorization', `Bearer ${reactToken}`)
      .send(payload)
      .expect(401);
  });

  it('rejects missing fields, invalid formats, duplicate email/mobile (409), body userId injection (400), and missing user (404)', async () => {
    const userId = randomUUID();
    const otherId = randomUUID();

    users.set(otherId, {
      id: otherId,
      name: 'Other User',
      email: 'taken@example.com',
      credential_id: randomUUID(),
      status: 'ACTIVE',
      gender: 'MALE',
      dob: '1990-01-01',
      mobile_number: '+94779998888',
      profile_completed: true,
      profile_completed_at: new Date(),
      version: 1,
    });
    users.set(userId, {
      id: userId,
      name: 'Target User',
      email: 'target@example.com',
      credential_id: randomUUID(),
      status: 'ACTIVE',
      gender: null,
      dob: null,
      mobile_number: null,
      profile_completed: false,
      profile_completed_at: null,
      version: 1,
    });
    authContextByUser.set(userId, {
      provider: 'google',
      emailVerified: true,
    });

    const token = signJwt(userId, 'target@example.com');

    await request(app.getHttpServer())
      .post('/api/v1/users/profile/complete')
      .set('Authorization', `Bearer ${token}`)
      .send({ gender: 'MALE' })
      .expect(400);

    await request(app.getHttpServer())
      .post('/api/v1/users/profile/complete')
      .set('Authorization', `Bearer ${token}`)
      .send({
        userId: randomUUID(),
        gender: 'MALE',
        dob: '1995-05-15',
        email: 'target@example.com',
        mobile_number: '+94771234567',
      })
      .expect(400);

    await request(app.getHttpServer())
      .post('/api/v1/users/profile/complete')
      .set('Authorization', `Bearer ${token}`)
      .send({
        gender: 'MALE',
        dob: '2000-02-30',
        email: 'target@example.com',
        mobile_number: '+94771234567',
      })
      .expect(400);

    const dupEmail = await request(app.getHttpServer())
      .post('/api/v1/users/profile/complete')
      .set('Authorization', `Bearer ${token}`)
      .send({
        gender: 'OTHER',
        dob: '1998-03-10',
        email: 'TAKEN@example.com',
        mobile_number: '+94771112222',
      })
      .expect(409);
    expect(dupEmail.body.error.code).toBe('EMAIL_ALREADY_EXISTS');

    const dupMobile = await request(app.getHttpServer())
      .post('/api/v1/users/profile/complete')
      .set('Authorization', `Bearer ${token}`)
      .send({
        gender: 'OTHER',
        dob: '1998-03-10',
        email: 'target@example.com',
        mobile_number: '+94779998888',
      })
      .expect(409);
    expect(dupMobile.body.error.code).toBe('MOBILE_NUMBER_ALREADY_EXISTS');

    const missingId = randomUUID();
    authContextByUser.set(missingId, { provider: 'google', emailVerified: true });
    const missingRes = await request(app.getHttpServer())
      .post('/api/v1/users/profile/complete')
      .set('Authorization', `Bearer ${signJwt(missingId, 'new@example.com')}`)
      .send({
        gender: 'OTHER',
        dob: '1998-03-10',
        email: 'new@example.com',
        mobile_number: '+94771112222',
      })
      .expect(404);
    expect(missingRes.body.error.code).toBe('USER_NOT_FOUND');
  });
});

describePg('REQ-16 Profile Completion API — Live PostgreSQL & Concurrency Integration', () => {
  const pgHost = process.env.PG_HOST || 'localhost';
  const adminUrl =
    process.env.PG_ADMIN_DATABASE_URL ||
    `postgresql://app:app@${pgHost}:5432/postgres`;
  const testDbName = `user_db_profile_test_${Date.now()}`;
  const testDbUrl = `postgresql://app:app@${pgHost}:5432/${testDbName}`;

  let adminPool: Pool;
  let db: DatabaseService;
  let app: INestApplication;
  const originalDbUrl = process.env.DATABASE_URL;
  const originalFetch = global.fetch;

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

  function signJwt(sub: string, email: string): string {
    return jwt.sign(
      { sub, email, jti: randomUUID(), permissions: [] },
      keys.privateKey,
      {
        algorithm: 'RS256',
        keyid: 'kid-pg-profile',
        expiresIn: '15m',
        issuer: 'auth-service',
        audience: 'rabbitmq-app',
      },
    );
  }

  beforeAll(async () => {
    process.env.AUTH_SERVICE_BASE_URL = 'http://auth.pg.local';
    process.env.INTROSPECTION_SERVICE_TOKEN = 'pg-internal-secret';
    process.env.JWT_ISSUER = 'auth-service';
    process.env.JWT_AUDIENCE = 'rabbitmq-app';

    adminPool = new Pool({ connectionString: adminUrl });
    await adminPool.query(`CREATE DATABASE ${testDbName}`);
    process.env.DATABASE_URL = testDbUrl;

    db = new DatabaseService();
    await db.onModuleInit();

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/.well-known/jwks.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            keys: [{ ...jwk, use: 'sig', alg: 'RS256', kid: 'kid-pg-profile' }],
          }),
        } as Response;
      }
      if (url.endsWith('/auth/tokens/introspect')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { token?: string };
        const decoded = jwt.decode(body.token ?? '') as {
          sub: string;
          email?: string;
          jti: string;
        };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            active: true,
            sub: decoded.sub,
            email: decoded.email,
            jti: decoded.jti,
            permissions: [],
            tokenUse: 'access',
            provider: 'google',
            emailVerified: true,
          }),
        } as Response;
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    const moduleRef = await Test.createTestingModule({
      imports: [AuthClientModule],
      controllers: [UsersProfileController],
      providers: [
        { provide: DatabaseService, useValue: db },
        UsersService,
        { provide: OutboxService, useValue: {} },
        {
          provide: 'AUTH_SERVICE',
          useValue: { connect: jest.fn(), close: jest.fn() },
        },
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
  });

  afterAll(async () => {
    global.fetch = originalFetch;
    if (app) {
      await app.close();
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

  it('serializes concurrent same-user replay (200 + 409) and concurrent same-mobile claims (200 + 409) in PostgreSQL', async () => {
    const user1 = randomUUID();
    const user2 = randomUUID();
    await db.query(
      `INSERT INTO users (id, name, email, credential_id, status)
       VALUES ($1, 'OAuth One', 'oauth1@example.test', $2, 'ACTIVE'),
              ($3, 'OAuth Two', 'oauth2@example.test', $4, 'ACTIVE')`,
      [user1, randomUUID(), user2, randomUUID()],
    );

    const sharedMobile = '+94775551234';

    // 1. Concurrent completion attempts from two different Google OAuth users for the same mobile_number
    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/v1/users/profile/complete')
        .set('Authorization', `Bearer ${signJwt(user1, 'oauth1@example.test')}`)
        .send({
          gender: 'MALE',
          dob: '1992-07-04',
          email: 'oauth1@example.test',
          mobile_number: sharedMobile,
        }),
      request(app.getHttpServer())
        .post('/api/v1/users/profile/complete')
        .set('Authorization', `Bearer ${signJwt(user2, 'oauth2@example.test')}`)
        .send({
          gender: 'FEMALE',
          dob: '1993-08-05',
          email: 'oauth2@example.test',
          mobile_number: sharedMobile,
        }),
    ]);

    expect([r1.status, r2.status].sort()).toEqual([200, 409]);

    const loserId = r1.status === 200 ? user2 : user1;
    const loserEmail =
      loserId === user2 ? 'oauth2@example.test' : 'oauth1@example.test';

    // 2. Concurrent same-user replay -> 200 + 409 PROFILE_ALREADY_COMPLETED
    const [s1, s2] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/v1/users/profile/complete')
        .set('Authorization', `Bearer ${signJwt(loserId, loserEmail)}`)
        .send({
          gender: 'FEMALE',
          dob: '1993-08-05',
          email: loserEmail,
          mobile_number: '+94775559999',
        }),
      request(app.getHttpServer())
        .post('/api/v1/users/profile/complete')
        .set('Authorization', `Bearer ${signJwt(loserId, loserEmail)}`)
        .send({
          gender: 'FEMALE',
          dob: '1993-08-05',
          email: loserEmail,
          mobile_number: '+94775559998',
        }),
    ]);
    expect([s1.status, s2.status].sort()).toEqual([200, 409]);
  });
});
