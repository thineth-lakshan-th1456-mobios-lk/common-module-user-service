import {
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { generateKeyPairSync, randomUUID } from 'crypto';
import * as request from 'supertest';
import { IntrospectionService } from '../src/common/auth/introspection.service';
import { JwksService } from '../src/common/auth/jwks.service';
import { RevocationService } from '../src/common/auth/revocation.service';
import { ApiErrorException } from '../src/common/errors/api-error.exception';
import { ApiExceptionFilter } from '../src/common/filters/api-exception.filter';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { ResponseEnvelopeInterceptor } from '../src/common/interceptors/response-envelope.interceptor';
import { UsersContactController } from '../src/controllers/users-contact.controller';
import { DatabaseService } from '../src/database/database.service';
import { OutboxService } from '../src/messaging/outbox/outbox.service';
import { VERIFICATION_DELIVERY } from '../src/notifications/verification-delivery.interface';
import {
  AUTH_EMAIL_UPDATED_EVENT,
  ContactChangeService,
} from '../src/services/contact-change.service';

interface UserRow {
  id: string;
  email: string;
  mobile_number: string | null;
  status: string;
  email_verified: boolean;
  email_verified_at: Date | null;
  mobile_verified: boolean;
  mobile_verified_at: Date | null;
  deleted_at: Date | null;
}

interface PendingRow {
  id: string;
  user_id: string;
  channel: 'email' | 'mobile';
  new_value: string;
  otp_hash: string;
  expires_at: Date;
  attempts: number;
  resend_count: number;
  last_sent_at: Date;
  status: 'PENDING' | 'VERIFIED' | 'INVALIDATED';
  verified_at: Date | null;
}

describe('REQ-21 Contact Change & OTP Re-Verification', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const publicKeyPem = publicKey
    .export({ type: 'spki', format: 'pem' })
    .toString();
  const privateKeyPem = privateKey
    .export({ type: 'pkcs8', format: 'pem' })
    .toString();

  let app: INestApplication;
  let jwtService: JwtService;
  let users: Map<string, UserRow>;
  let requests: PendingRow[];
  let outboxRows: Array<{ eventType: string; payload: Record<string, unknown> }>;
  let sentEmails: Array<{ userId: string; email: string; otp: string }>;
  let sentMobiles: Array<{ userId: string; mobileNumber: string; otp: string }>;
  let revokedJtis: Set<string>;
  let simulateUniqueViolationOnNextUpdate: string | null;
  let simulateOutboxDbFailure: boolean;

  let databaseServiceMock: {
    withTransaction: jest.Mock;
  };
  let outboxServiceMock: {
    enqueue: jest.Mock;
    triggerImmediateFlush: jest.Mock;
  };

  function signToken(sub: string, overrides: Record<string, unknown> = {}) {
    return jwtService.sign(
      {
        sub,
        email: users.get(sub)?.email ?? 'user@example.test',
        jti: randomUUID(),
        token_use: 'access',
        iss: 'auth-service',
        aud: 'common-module',
        ...overrides,
      },
      {
        algorithm: 'RS256',
        privateKey: privateKeyPem,
        keyid: 'test-kid-1',
        expiresIn: '15m',
      },
    );
  }

  function createUser(
    id: string,
    email: string,
    mobile_number: string | null = '+94770000001',
    status = 'ACTIVE',
  ): UserRow {
    const row: UserRow = {
      id,
      email,
      mobile_number,
      status,
      email_verified: true,
      email_verified_at: new Date('2026-12-01T00:00:00Z'),
      mobile_verified: Boolean(mobile_number),
      mobile_verified_at: mobile_number ? new Date('2026-12-01T00:00:00Z') : null,
      deleted_at: null,
    };
    users.set(id, row);
    return row;
  }

  beforeEach(async () => {
    process.env.JWT_ISSUER = 'auth-service';
    process.env.JWT_AUDIENCE = 'common-module';
    process.env.CONTACT_CHANGE_RESEND_COOLDOWN_SECONDS = '60';
    process.env.CONTACT_CHANGE_MAX_VERIFY_ATTEMPTS = '5';

    users = new Map();
    requests = [];
    outboxRows = [];
    sentEmails = [];
    sentMobiles = [];
    revokedJtis = new Set();
    simulateUniqueViolationOnNextUpdate = null;
    simulateOutboxDbFailure = false;

    const createClient = () => ({
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM users') && sql.includes('FOR UPDATE')) {
          const id = params[0] as string;
          const u = users.get(id);
          return { rows: u && !u.deleted_at ? [u] : [], rowCount: u ? 1 : 0 };
        }
        if (sql.includes('FROM users WHERE LOWER(email)')) {
          const email = (params[0] as string).toLowerCase();
          const selfId = params[1] as string;
          const match = [...users.values()].find(
            (u) => u.email.toLowerCase() === email && u.id !== selfId,
          );
          return { rows: match ? [{ id: match.id }] : [], rowCount: match ? 1 : 0 };
        }
        if (sql.includes('FROM users WHERE mobile_number')) {
          const mob = params[0] as string;
          const selfId = params[1] as string;
          const match = [...users.values()].find(
            (u) => u.mobile_number === mob && u.id !== selfId,
          );
          return { rows: match ? [{ id: match.id }] : [], rowCount: match ? 1 : 0 };
        }
        if (sql.includes('FROM contact_change_requests') && sql.includes("status = 'PENDING'")) {
          const [userId, channel] = params as [string, 'email' | 'mobile'];
          const found = requests.find(
            (r) => r.user_id === userId && r.channel === channel && r.status === 'PENDING',
          );
          return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
        }
        if (sql.includes('UPDATE contact_change_requests') && sql.includes("status = 'INVALIDATED'")) {
          const id = params[0] as string;
          const row = requests.find((r) => r.id === id);
          if (row) row.status = 'INVALIDATED';
          return { rows: [], rowCount: row ? 1 : 0 };
        }
        if (sql.includes('INSERT INTO contact_change_requests')) {
          const [id, userId, channel, newValue, otpHash, expiresAt, resendCount] =
            params as [string, string, 'email' | 'mobile', string, string, Date, number];
          requests.push({
            id,
            user_id: userId,
            channel,
            new_value: newValue,
            otp_hash: otpHash,
            expires_at: expiresAt,
            attempts: 0,
            resend_count: resendCount,
            last_sent_at: new Date(),
            status: 'PENDING',
            verified_at: null,
          });
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('SET attempts = attempts + 1')) {
          const id = params[0] as string;
          const row = requests.find((r) => r.id === id);
          if (row) row.attempts += 1;
          return { rows: [], rowCount: row ? 1 : 0 };
        }
        if (sql.includes('UPDATE users') && sql.includes('email_verified = TRUE')) {
          if (simulateUniqueViolationOnNextUpdate) {
            const constraint = simulateUniqueViolationOnNextUpdate;
            simulateUniqueViolationOnNextUpdate = null;
            throw { driverError: { code: '23505', constraint } };
          }
          const [newEmail, now, userId] = params as [string, Date, string];
          const u = users.get(userId)!;
          u.email = newEmail;
          u.email_verified = true;
          u.email_verified_at = now;
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('UPDATE users') && sql.includes('mobile_verified = TRUE')) {
          if (simulateUniqueViolationOnNextUpdate) {
            const constraint = simulateUniqueViolationOnNextUpdate;
            simulateUniqueViolationOnNextUpdate = null;
            throw { driverError: { code: '23505', constraint } };
          }
          const [newMob, now, userId] = params as [string, Date, string];
          const u = users.get(userId)!;
          u.mobile_number = newMob;
          u.mobile_verified = true;
          u.mobile_verified_at = now;
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('UPDATE contact_change_requests') && sql.includes("status = 'VERIFIED'")) {
          const [now, id] = params as [Date, string];
          const row = requests.find((r) => r.id === id);
          if (row) {
            row.status = 'VERIFIED';
            row.verified_at = now;
          }
          return { rows: [], rowCount: row ? 1 : 0 };
        }
        return { rows: [], rowCount: 0 };
      },
    });

    // Serialize transactions just like PostgreSQL FOR UPDATE row locks
    let txChain = Promise.resolve();
    databaseServiceMock = {
      withTransaction: jest.fn((fn: (c: unknown) => Promise<unknown>) => {
        const run = txChain.then(async () => {
          const usersSnapshot = new Map(
            [...users.entries()].map(([k, v]) => [k, { ...v }]),
          );
          const requestsSnapshot = requests.map((r) => ({ ...r }));
          try {
            return await fn(createClient());
          } catch (err) {
            users = usersSnapshot;
            requests = requestsSnapshot;
            throw err;
          }
        });
        txChain = run.then(
          () => undefined,
          () => undefined,
        );
        return run;
      }),
    };

    outboxServiceMock = {
      enqueue: jest.fn(async (_client, params) => {
        if (simulateOutboxDbFailure) {
          throw new Error('Outbox insert failed');
        }
        outboxRows.push({
          eventType: params.eventType,
          payload: params.payload,
        });
        return randomUUID();
      }),
      triggerImmediateFlush: jest.fn(),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [JwtModule.register({})],
      controllers: [UsersContactController],
      providers: [
        ContactChangeService,
        JwtAuthGuard,
        { provide: DatabaseService, useValue: databaseServiceMock },
        { provide: OutboxService, useValue: outboxServiceMock },
        {
          provide: VERIFICATION_DELIVERY,
          useValue: {
            sendEmailVerification: jest.fn(async (input) => {
              sentEmails.push({
                userId: input.userId,
                email: input.email,
                otp: input.otp,
              });
            }),
            sendMobileOtp: jest.fn(async (input) => {
              sentMobiles.push({
                userId: input.userId,
                mobileNumber: input.mobileNumber,
                otp: input.otp,
              });
            }),
          },
        },
        {
          provide: JwksService,
          useValue: { getPublicKey: jest.fn(async () => publicKeyPem) },
        },
        {
          provide: RevocationService,
          useValue: {
            isTokenRevoked: jest.fn(async (jti: string) =>
              revokedJtis.has(jti),
            ),
          },
        },
        {
          provide: IntrospectionService,
          useValue: {
            introspect: jest.fn(async (token: string) => {
              const decoded = jwtService.decode(token) as { jti?: string };
              if (decoded?.jti && revokedJtis.has(decoded.jti)) {
                return { active: false };
              }
              return { active: true };
            }),
          },
        },
        { provide: APP_INTERCEPTOR, useClass: ResponseEnvelopeInterceptor },
      ],
    }).compile();

    jwtService = moduleRef.get(JwtService);
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(new ApiExceptionFilter());
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('requests email change, normalizes email, stores hashed OTP (not plaintext), and keeps active email unchanged until verified', async () => {
    const userId = randomUUID();
    createUser(userId, 'old@example.test');
    const token = signToken(userId);

    const reqRes = await request(app.getHttpServer())
      .post('/v1/users/me/email')
      .set('Authorization', `Bearer ${token}`)
      .send({ email: '  New.Email@Example.TEST  ' })
      .expect(200);

    expect(reqRes.body.status).toBe('success');
    expect(reqRes.body.data.pendingEmail).toBe('new.email@example.test');
    expect(users.get(userId)!.email).toBe('old@example.test');
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0].otp).toMatch(/^\d{6}$/);
    expect(requests[0].otp_hash).not.toBe(sentEmails[0].otp);
    expect(requests[0].otp_hash).toHaveLength(64);

    const verifyRes = await request(app.getHttpServer())
      .post('/v1/users/me/email/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({ otp: sentEmails[0].otp })
      .expect(200);

    expect(verifyRes.body.data.email).toBe('new.email@example.test');
    expect(verifyRes.body.data.emailVerified).toBe(true);
    expect(users.get(userId)!.email).toBe('new.email@example.test');
    expect(requests[0].status).toBe('VERIFIED');
    expect(outboxRows).toHaveLength(1);
    expect(outboxRows[0].eventType).toBe(AUTH_EMAIL_UPDATED_EVENT);
    expect(outboxRows[0].payload).toMatchObject({
      userId,
      newEmail: 'new.email@example.test',
    });
    expect(outboxRows[0].payload.occurredAt).toBeDefined();
    expect(outboxServiceMock.triggerImmediateFlush).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid email (400), duplicate email (409), and same active email (409)', async () => {
    const userId = randomUUID();
    const otherId = randomUUID();
    createUser(userId, 'me@example.test');
    createUser(otherId, 'taken@example.test', '+94770000002');
    const token = signToken(userId);

    await request(app.getHttpServer())
      .post('/v1/users/me/email')
      .set('Authorization', `Bearer ${token}`)
      .send({ email: 'not-an-email' })
      .expect(400);

    const sameRes = await request(app.getHttpServer())
      .post('/v1/users/me/email')
      .set('Authorization', `Bearer ${token}`)
      .send({ email: 'ME@EXAMPLE.TEST' })
      .expect(409);
    expect(sameRes.body.error.code).toBe('SAME_EMAIL');

    const dupRes = await request(app.getHttpServer())
      .post('/v1/users/me/email')
      .set('Authorization', `Bearer ${token}`)
      .send({ email: 'taken@example.test' })
      .expect(409);
    expect(dupRes.body.error.code).toBe('EMAIL_ALREADY_EXISTS');
  });

  it('requests and verifies mobile number change atomically with outbox event', async () => {
    const userId = randomUUID();
    const otherId = randomUUID();
    createUser(userId, 'me@example.test', '+94770000001');
    createUser(otherId, 'other@example.test', '+94779999999');
    const token = signToken(userId);

    await request(app.getHttpServer())
      .post('/v1/users/me/mobile')
      .set('Authorization', `Bearer ${token}`)
      .send({ mobileNumber: '0771234567' })
      .expect(400);

    await request(app.getHttpServer())
      .post('/v1/users/me/mobile')
      .set('Authorization', `Bearer ${token}`)
      .send({ mobileNumber: '+94770000001' })
      .expect(409);

    await request(app.getHttpServer())
      .post('/v1/users/me/mobile')
      .set('Authorization', `Bearer ${token}`)
      .send({ mobileNumber: '+94779999999' })
      .expect(409);

    const reqRes = await request(app.getHttpServer())
      .post('/v1/users/me/mobile')
      .set('Authorization', `Bearer ${token}`)
      .send({ mobileNumber: '+94771234567' })
      .expect(200);

    expect(reqRes.body.data.pendingMobileNumber).toBe('+94771234567');
    expect(users.get(userId)!.mobile_number).toBe('+94770000001');

    const verifyRes = await request(app.getHttpServer())
      .post('/v1/users/me/mobile/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({ otp: sentMobiles[0].otp })
      .expect(200);

    expect(verifyRes.body.data.mobileNumber).toBe('+94771234567');
    expect(verifyRes.body.data.mobileVerified).toBe(true);
    expect(users.get(userId)!.mobile_number).toBe('+94771234567');
    expect(users.get(userId)!.mobile_verified).toBe(true);
    expect(users.get(userId)!.mobile_verified_at).toBeInstanceOf(Date);
    expect(outboxRows).toHaveLength(0);
    expect(outboxServiceMock.enqueue).not.toHaveBeenCalled();
    expect(outboxServiceMock.triggerImmediateFlush).not.toHaveBeenCalled();
  });

  it('rejects incorrect OTP, tracks attempts up to max, rejects expired OTP, and prevents OTP reuse', async () => {
    const userId = randomUUID();
    createUser(userId, 'me@example.test');
    const token = signToken(userId);

    await request(app.getHttpServer())
      .post('/v1/users/me/email')
      .set('Authorization', `Bearer ${token}`)
      .send({ email: 'next@example.test' })
      .expect(200);

    const validOtp = sentEmails[0].otp;
    const wrongOtp = validOtp === '000000' ? '000001' : '000000';

    for (let i = 0; i < 5; i += 1) {
      await request(app.getHttpServer())
        .post('/v1/users/me/email/verify')
        .set('Authorization', `Bearer ${token}`)
        .send({ otp: wrongOtp })
        .expect(400);
    }

    expect(requests[0].attempts).toBe(5);
    const maxRes = await request(app.getHttpServer())
      .post('/v1/users/me/email/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({ otp: validOtp })
      .expect(429);
    expect(maxRes.body.error.code).toBe('OTP_MAX_ATTEMPTS_EXCEEDED');

    // Simulate expiry
    requests[0].attempts = 0;
    requests[0].expires_at = new Date(Date.now() - 1000);
    const expRes = await request(app.getHttpServer())
      .post('/v1/users/me/email/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({ otp: validOtp })
      .expect(400);
    expect(expRes.body.error.code).toBe('OTP_EXPIRED');

    // Re-issue after cooldown and verify once, then reject reuse
    await request(app.getHttpServer())
      .post('/v1/users/me/email')
      .set('Authorization', `Bearer ${token}`)
      .send({ email: 'next2@example.test' })
      .expect(200);

    await request(app.getHttpServer())
      .post('/v1/users/me/email/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({ otp: sentEmails[1].otp })
      .expect(200);

    await request(app.getHttpServer())
      .post('/v1/users/me/email/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({ otp: sentEmails[1].otp })
      .expect(404);
  });

  it('enforces resend cooldown and invalidates previous OTP after cooldown', async () => {
    const userId = randomUUID();
    createUser(userId, 'me@example.test');
    const token = signToken(userId);

    await request(app.getHttpServer())
      .post('/v1/users/me/email')
      .set('Authorization', `Bearer ${token}`)
      .send({ email: 'first@example.test' })
      .expect(200);

    await request(app.getHttpServer())
      .post('/v1/users/me/email')
      .set('Authorization', `Bearer ${token}`)
      .send({ email: 'second@example.test' })
      .expect(429);

    requests[0].last_sent_at = new Date(Date.now() - 61_000);

    await request(app.getHttpServer())
      .post('/v1/users/me/email')
      .set('Authorization', `Bearer ${token}`)
      .send({ email: 'second@example.test' })
      .expect(200);

    expect(requests[0].status).toBe('INVALIDATED');
    expect(requests[1].status).toBe('PENDING');

    // Old OTP fails; new OTP succeeds
    await request(app.getHttpServer())
      .post('/v1/users/me/email/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({ otp: sentEmails[0].otp })
      .expect(400);

    await request(app.getHttpServer())
      .post('/v1/users/me/email/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({ otp: sentEmails[1].otp })
      .expect(200);

    expect(users.get(userId)!.email).toBe('second@example.test');
  });

  it('handles concurrent verification, DB 23505 uniqueness conflict, and outbox rollback', async () => {
    const userId = randomUUID();
    createUser(userId, 'me@example.test');
    const token = signToken(userId);

    await request(app.getHttpServer())
      .post('/v1/users/me/email')
      .set('Authorization', `Bearer ${token}`)
      .send({ email: 'race@example.test' })
      .expect(200);

    const otp = sentEmails[0].otp;

    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post('/v1/users/me/email/verify')
        .set('Authorization', `Bearer ${token}`)
        .send({ otp }),
      request(app.getHttpServer())
        .post('/v1/users/me/email/verify')
        .set('Authorization', `Bearer ${token}`)
        .send({ otp }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 404]);
    expect(outboxRows).toHaveLength(1);

    // DB 23505 unique constraint conflict
    await request(app.getHttpServer())
      .post('/v1/users/me/mobile')
      .set('Authorization', `Bearer ${token}`)
      .send({ mobileNumber: '+94778888888' })
      .expect(200);

    simulateUniqueViolationOnNextUpdate = 'uq_users_mobile_number';
    await request(app.getHttpServer())
      .post('/v1/users/me/mobile/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({ otp: sentMobiles[0].otp })
      .expect(409);

    expect(users.get(userId)!.mobile_number).toBe('+94770000001');

    // Outbox failure on email verify rolls back user update atomically
    await request(app.getHttpServer())
      .post('/v1/users/me/email')
      .set('Authorization', `Bearer ${token}`)
      .send({ email: 'rollback@example.test' })
      .expect(200);

    simulateOutboxDbFailure = true;
    await request(app.getHttpServer())
      .post('/v1/users/me/email/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({ otp: sentEmails[1].otp })
      .expect(500);

    expect(users.get(userId)!.email).toBe('race@example.test');
  });

  it('rejects missing, expired, revoked tokens (401) and unknown user (404)', async () => {
    const userId = randomUUID();
    createUser(userId, 'me@example.test');
    const jti = randomUUID();
    const validToken = signToken(userId, { jti });
    const expiredToken = jwtService.sign(
      {
        sub: userId,
        email: 'me@example.test',
        jti: randomUUID(),
        token_use: 'access',
        iss: 'auth-service',
        aud: 'common-module',
      },
      {
        algorithm: 'RS256',
        privateKey: privateKeyPem,
        keyid: 'test-kid-1',
        expiresIn: '-10s',
      },
    );

    await request(app.getHttpServer())
      .post('/v1/users/me/email')
      .send({ email: 'a@example.test' })
      .expect(401);

    await request(app.getHttpServer())
      .post('/v1/users/me/email')
      .set('Authorization', `Bearer ${expiredToken}`)
      .send({ email: 'a@example.test' })
      .expect(401);

    revokedJtis.add(jti);
    await request(app.getHttpServer())
      .post('/v1/users/me/email')
      .set('Authorization', `Bearer ${validToken}`)
      .send({ email: 'a@example.test' })
      .expect(401);

    const missingUserToken = signToken(randomUUID());
    await request(app.getHttpServer())
      .post('/v1/users/me/email')
      .set('Authorization', `Bearer ${missingUserToken}`)
      .send({ email: 'a@example.test' })
      .expect(404);
  });
});
