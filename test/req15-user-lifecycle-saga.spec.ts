import { RmqContext } from '@nestjs/microservices';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createPublicKey, generateKeyPairSync, randomUUID } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { Pool } from 'pg';
import * as request from 'supertest';
import { AuthClientModule } from '../src/auth/auth-client.module';
import { DatabaseService } from '../src/database/database.service';
import { AccountPolicyConfig } from '../src/users/config/account-policy.config';
import { OutboxService } from '../src/users/outbox.service';
import { SagaTimeoutSweeper } from '../src/users/saga-timeout.sweeper';
import { UsersLifecycleController } from '../src/users/users-lifecycle.controller';
import {
  AccountSagaRow,
  UsersLifecycleService,
} from '../src/users/users-lifecycle.service';
import {
  NonRetryableUserSagaError,
  UsersSagaController,
} from '../src/users/users-saga.controller';

const runLivePg = process.env.RUN_PG_TESTS === 'true';
const describePg = runLivePg ? describe : describe.skip;

describe('REQ-15/REQ-16 User Service — Lifecycle API, Security, Reactivation & Scoped Idempotency (Unit)', () => {
  let app: INestApplication;
  let lifecycleService: UsersLifecycleService;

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
  const consumedReactivationJtis = new Set<string>();

  interface MemUser {
    id: string;
    status: string;
    version: number;
    deactivated_at: Date | null;
    deleted_at: Date | null;
    reactivated_at?: Date | null;
  }

  const users = new Map<string, MemUser>();
  const sagas = new Map<string, AccountSagaRow>();
  const outboxRows: Array<Record<string, unknown>> = [];

  function signJwt(
    sub: string,
    permissions: string[] = [],
    jti = randomUUID(),
    extraClaims: Record<string, unknown> = {},
  ): string {
    return jwt.sign(
      { sub, email: `${sub}@example.test`, jti, permissions, ...extraClaims },
      keys.privateKey,
      {
        algorithm: 'RS256',
        keyid: 'kid-lifecycle-test',
        expiresIn: '15m',
        issuer: 'auth-service',
        audience: 'rabbitmq-app',
      },
    );
  }

  const runQuery = async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM account_sagas') && sql.includes('idempotency_key = $3')) {
      const [initiatedBy, userId, key] = params as [string, string, string];
      const match = Array.from(sagas.values()).find(
        (s) =>
          s.initiated_by === initiatedBy &&
          s.user_id === userId &&
          s.idempotency_key === key,
      );
      return { rows: match ? [match] : [], rowCount: match ? 1 : 0 };
    }

    if (sql.includes('FROM users') && sql.includes('FOR UPDATE')) {
      const [id] = params as [string];
      const row = users.get(id);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }

    if (sql.includes('MAX(saga_generation)')) {
      const [userId] = params as [string];
      const maxGen = Array.from(sagas.values())
        .filter((s) => s.user_id === userId)
        .reduce((acc, s) => Math.max(acc, Number(s.saga_generation)), 0);
      return { rows: [{ next_gen: maxGen + 1 }], rowCount: 1 };
    }

    if (sql.includes('UPDATE users') && sql.includes('SET status = $2')) {
      const [id, status] = params as [string, string];
      const row = users.get(id);
      if (row) {
        row.status = status;
        row.version += 1;
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    if (sql.includes('INSERT INTO account_sagas')) {
      const [
        id,
        userId,
        sagaGeneration,
        sagaType,
        policy,
        state,
        prevUserStatus,
        initiatedBy,
        correlationId,
        reasonCode,
        idempotencyKey,
        requestHash,
      ] = params as [
        string,
        string,
        number,
        'DEACTIVATE' | 'SOFT_DELETE' | 'HARD_DELETE' | 'REACTIVATE',
        'soft_delete' | 'hard_delete',
        string,
        string,
        string,
        string,
        string | null,
        string | null,
        string | null,
      ];
      sagas.set(id, {
        id,
        user_id: userId,
        saga_generation: sagaGeneration,
        saga_type: sagaType,
        policy,
        state,
        previous_user_status: prevUserStatus,
        previous_credential_status: null,
        initiated_by: initiatedBy,
        correlation_id: correlationId,
        reason_code: reasonCode,
        idempotency_key: idempotencyKey,
        request_hash: requestHash,
        last_error: null,
        expires_at: new Date(Date.now() + 300_000),
        created_at: new Date(),
        updated_at: new Date(),
        completed_at: null,
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes('INSERT INTO outbox')) {
      const [id, eventType, payloadJson, , correlationId, aggregateId] = params as [
        string,
        string,
        string,
        number,
        string | null,
        string | null,
      ];
      outboxRows.push({
        id,
        event_type: eventType,
        payload: JSON.parse(payloadJson),
        correlation_id: correlationId,
        aggregate_id: aggregateId,
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes('FROM account_sagas') && sql.includes('WHERE id = $1 AND user_id = $2')) {
      const [id, userId] = params as [string, string];
      const row = sagas.get(id);
      const found = row && row.user_id === userId ? row : null;
      return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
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
    process.env.ACCOUNT_DELETE_POLICY = 'soft_delete';
    delete process.env.SAGA_STATUS_TOKEN_SECRET;
    process.env.AUTH_SERVICE_BASE_URL = 'http://auth.unit.local';
    process.env.INTROSPECTION_SERVICE_TOKEN = 'unit-internal-secret';
    process.env.JWT_ISSUER = 'auth-service';
    process.env.JWT_AUDIENCE = 'rabbitmq-app';
    process.env.DISABLE_OUTBOX_POLLER = 'true';

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/.well-known/jwks.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            keys: [{ ...jwk, use: 'sig', alg: 'RS256', kid: 'kid-lifecycle-test' }],
          }),
        } as Response;
      }
      if (url.endsWith('/auth/tokens/introspect')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { token?: string };
        const decoded = jwt.decode(body.token ?? '') as {
          sub: string;
          jti: string;
          permissions?: string[];
          token_use?: 'access' | 'reactivation';
          scope?: string;
        } | null;
        if (
          !decoded ||
          revokedJtis.has(decoded.jti) ||
          consumedReactivationJtis.has(decoded.jti)
        ) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ active: false }),
          } as Response;
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            active: true,
            sub: decoded.sub,
            jti: decoded.jti,
            permissions: decoded.permissions ?? [],
            tokenUse:
              decoded.token_use === 'reactivation' ? 'reactivation' : 'access',
            scope: decoded.scope,
          }),
        } as Response;
      }
      if (url.endsWith('/auth/reactivation-token/consume')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          jti?: string;
          userId?: string;
        };
        if (!body.jti || consumedReactivationJtis.has(body.jti)) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ consumed: false }),
          } as Response;
        }
        consumedReactivationJtis.add(body.jti);
        return {
          ok: true,
          status: 200,
          json: async () => ({ consumed: true }),
        } as Response;
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    const moduleRef = await Test.createTestingModule({
      imports: [AuthClientModule],
      controllers: [UsersLifecycleController],
      providers: [
        AccountPolicyConfig,
        UsersLifecycleService,
        { provide: DatabaseService, useValue: mockDb },
        OutboxService,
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

    lifecycleService = moduleRef.get(UsersLifecycleService);
  });

  beforeEach(() => {
    users.clear();
    sagas.clear();
    outboxRows.length = 0;
    revokedJtis.clear();
    consumedReactivationJtis.clear();
  });

  afterAll(async () => {
    global.fetch = originalFetch;
    await app.close();
  });

  it('enforces owner/admin authorization, scoped Idempotency-Key replay vs 409 conflict, zero-PII enum reasonCode, and complete Saga Status API removal (404)', async () => {
    const ownerId = randomUUID();
    const otherId = randomUUID();
    users.set(ownerId, {
      id: ownerId,
      status: 'ACTIVE',
      version: 1,
      deactivated_at: null,
      deleted_at: null,
    });

    const otherToken = signJwt(otherId, ['user.read']);
    const ownerJti = randomUUID();
    const ownerToken = signJwt(ownerId, [], ownerJti);

    // 1. Non-owner with only user.read cannot deactivate
    await request(app.getHttpServer())
      .post(`/v1/users/${ownerId}/deactivate`)
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ reasonCode: 'USER_REQUESTED' })
      .expect(403);

    // 2. Raw free-text reason rejected by DTO ValidationPipe
    await request(app.getHttpServer())
      .post(`/v1/users/${ownerId}/deactivate`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ reason: 'I want out because my email is test@example.com' })
      .expect(400);

    // 3. Owner initiates deactivate with Idempotency-Key
    const first = await request(app.getHttpServer())
      .post(`/v1/users/${ownerId}/deactivate`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', 'idem-key-1')
      .set('X-Correlation-ID', 'corr-deact-1')
      .send({ reasonCode: 'USER_REQUESTED' })
      .expect(202);

    expect(first.headers['x-correlation-id']).toBe('corr-deact-1');
    expect(first.body).toEqual({
      success: true,
      message: 'Account deactivation initiated',
      data: {
        userId: ownerId,
        status: 'PENDING_DEACTIVATION',
      },
    });
    expect(first.body.data.sagaId).toBeUndefined();
    expect(first.body.data.policy).toBeUndefined();
    expect(first.body.data.sagaState).toBeUndefined();
    expect(first.headers.location).toBeUndefined();
    expect(outboxRows[0].event_type).toBe('auth.account.deactivate.v1');
    const sagaPayload = (
      outboxRows[0].payload as Record<string, Record<string, unknown>>
    ).payload;
    const sagaId = sagaPayload.sagaId as string;
    expect(sagaPayload).toEqual({
      sagaId,
      userId: ownerId,
      sagaGeneration: 1,
      reasonCode: 'USER_REQUESTED',
    });

    // 4. Exact Idempotency-Key replay returns clean 202 without creating a duplicate Saga
    const replay = await request(app.getHttpServer())
      .post(`/v1/users/${ownerId}/deactivate`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', 'idem-key-1')
      .send({ reasonCode: 'USER_REQUESTED' })
      .expect(202);
    expect(replay.body).toEqual({
      success: true,
      message: 'Account deactivation initiated',
      data: {
        userId: ownerId,
        status: 'PENDING_DEACTIVATION',
      },
    });
    expect(outboxRows).toHaveLength(1);

    // 5. Same Idempotency-Key with different payload -> 409 IDEMPOTENCY_KEY_CONFLICT
    await request(app.getHttpServer())
      .post(`/v1/users/${ownerId}/deactivate`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', 'idem-key-1')
      .send({ reasonCode: 'ADMIN_ACTION' })
      .expect(409);

    // 6. Same Idempotency-Key with different operation (DELETE) -> 409 IDEMPOTENCY_KEY_CONFLICT
    await request(app.getHttpServer())
      .delete(`/v1/users/${ownerId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', 'idem-key-1')
      .send({ reasonCode: 'USER_REQUESTED' })
      .expect(409);

    // 7. Both removed endpoints (Saga Status GET and Hard Delete Recover POST) return 404 even with headers/admin perms
    const adminDeleteToken = signJwt(randomUUID(), ['user.delete']);
    await request(app.getHttpServer())
      .get(`/v1/users/${ownerId}/sagas/${sagaId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(404);

    await request(app.getHttpServer())
      .get(`/v1/users/${ownerId}/sagas/${sagaId}`)
      .set('X-Saga-Status-Token', 'forged.status.token')
      .expect(404);

    await request(app.getHttpServer())
      .post(`/v1/users/${ownerId}/sagas/${sagaId}/recover`)
      .set('Authorization', `Bearer ${adminDeleteToken}`)
      .expect(404);
  });

  it('enforces REQ-16 reactivation authorization, single-use reactivation tokens, state conflicts, and audit tracking', async () => {
    const targetId = randomUUID();
    const otherId = randomUUID();
    const adminId = randomUUID();
    users.set(targetId, {
      id: targetId,
      status: 'DEACTIVATED',
      version: 2,
      deactivated_at: new Date(),
      deleted_at: null,
    });

    const missingOrWrongPermToken = signJwt(otherId, ['user.deactivate', 'user.delete']);
    const adminReactToken = signJwt(adminId, ['user.reactivate']);
    const selfReactivationToken = signJwt(targetId, [], randomUUID(), {
      token_use: 'reactivation',
      scope: 'account:reactivate',
    });
    const otherUserReactivationToken = signJwt(otherId, [], randomUUID(), {
      token_use: 'reactivation',
      scope: 'account:reactivate',
    });

    // Missing JWT -> 401
    await request(app.getHttpServer())
      .post(`/v1/users/${targetId}/reactivate`)
      .send({ reasonCode: 'USER_REQUESTED' })
      .expect(401);

    // Other user without user.reactivate -> 403
    await request(app.getHttpServer())
      .post(`/v1/users/${targetId}/reactivate`)
      .set('Authorization', `Bearer ${missingOrWrongPermToken}`)
      .send({ reasonCode: 'ADMIN_ACTION' })
      .expect(403);

    // Reactivation token for another user cannot target targetId -> 403
    await request(app.getHttpServer())
      .post(`/v1/users/${targetId}/reactivate`)
      .set('Authorization', `Bearer ${otherUserReactivationToken}`)
      .send({ reasonCode: 'USER_REQUESTED' })
      .expect(403);

    // Reactivation token rejected on non-reactivation endpoints (401)
    await request(app.getHttpServer())
      .post(`/v1/users/${targetId}/deactivate`)
      .set('Authorization', `Bearer ${selfReactivationToken}`)
      .send({ reasonCode: 'USER_REQUESTED' })
      .expect(401);

    // Owner single-use reactivation token -> 202 Accepted & token consumed
    const selfRes = await request(app.getHttpServer())
      .post(`/v1/users/${targetId}/reactivate`)
      .set('Authorization', `Bearer ${selfReactivationToken}`)
      .set('X-Correlation-ID', 'corr-react-self')
      .send({ reasonCode: 'USER_REQUESTED' })
      .expect(202);

    expect(selfRes.body).toEqual({
      success: true,
      message: 'Account reactivation initiated',
      data: {
        userId: targetId,
        status: 'PENDING_REACTIVATION',
      },
    });
    expect(selfRes.body.data.sagaId).toBeUndefined();
    expect(selfRes.body.data.policy).toBeUndefined();
    expect(selfRes.body.data.sagaState).toBeUndefined();
    expect(users.get(targetId)?.status).toBe('PENDING_REACTIVATION');
    expect(outboxRows[0].event_type).toBe('auth.account.reactivate.v1');
    expect(
      (outboxRows[0].payload as Record<string, Record<string, unknown>>).payload,
    ).toMatchObject({
      sagaId: expect.any(String),
      userId: targetId,
      sagaGeneration: 1,
      reasonCode: 'USER_REQUESTED',
      actorId: targetId,
    });

    // Single-use token replay rejected with 401
    await request(app.getHttpServer())
      .post(`/v1/users/${targetId}/reactivate`)
      .set('Authorization', `Bearer ${selfReactivationToken}`)
      .send({ reasonCode: 'USER_REQUESTED' })
      .expect(401);

    // Conflicting operation in progress -> 409
    await request(app.getHttpServer())
      .post(`/v1/users/${targetId}/reactivate`)
      .set('Authorization', `Bearer ${adminReactToken}`)
      .send({ reasonCode: 'ADMIN_ACTION' })
      .expect(409);

    // Already ACTIVE -> 409 ACCOUNT_ALREADY_ACTIVE
    users.set(targetId, {
      id: targetId,
      status: 'ACTIVE',
      version: 3,
      deactivated_at: null,
      deleted_at: null,
    });
    await request(app.getHttpServer())
      .post(`/v1/users/${targetId}/reactivate`)
      .set('Authorization', `Bearer ${adminReactToken}`)
      .send({ reasonCode: 'ADMIN_ACTION' })
      .expect(409);

    // DELETED account -> 409 INVALID_ACCOUNT_STATE
    users.set(targetId, {
      id: targetId,
      status: 'DELETED',
      version: 4,
      deactivated_at: new Date(),
      deleted_at: new Date(),
    });
    await request(app.getHttpServer())
      .post(`/v1/users/${targetId}/reactivate`)
      .set('Authorization', `Bearer ${adminReactToken}`)
      .send({ reasonCode: 'ADMIN_ACTION' })
      .expect(409);

    // Hard-deleted / non-existent user -> 404
    await request(app.getHttpServer())
      .post(`/v1/users/${randomUUID()}/reactivate`)
      .set('Authorization', `Bearer ${adminReactToken}`)
      .send({ reasonCode: 'ADMIN_ACTION' })
      .expect(404);
  });

  it('processes UsersSagaController replies (deactivate, soft_delete, hard_delete, compensation, failed past boundary), retries, DLQ, and OutboxService DEAD_LETTERED', async () => {
    const userId = randomUUID();
    const sagaId = randomUUID();
    users.set(userId, {
      id: userId,
      status: 'PENDING_DELETION',
      version: 2,
      deactivated_at: null,
      deleted_at: null,
    });
    sagas.set(sagaId, {
      id: sagaId,
      user_id: userId,
      saga_generation: 1,
      saga_type: 'DEACTIVATE',
      policy: 'soft_delete',
      state: 'AUTH_COMMAND_SENT',
      previous_user_status: 'ACTIVE',
      previous_credential_status: null,
      initiated_by: userId,
      correlation_id: 'corr-1',
      idempotency_key: null,
      request_hash: null,
      last_error: null,
      expires_at: new Date(Date.now() + 300_000),
      created_at: new Date(),
      updated_at: new Date(),
      completed_at: null,
    });

    const processedEvents = new Set<string>();
    const inboxClient = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM processed_events')) {
          const [eid] = params as [string];
          return {
            rows: processedEvents.has(eid) ? [{ event_id: eid }] : [],
            rowCount: processedEvents.has(eid) ? 1 : 0,
          };
        }
        if (sql.includes('INSERT INTO processed_events')) {
          const [eid] = params as [string];
          processedEvents.add(eid);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('FROM account_sagas') && sql.includes('FOR UPDATE')) {
          const [id] = params as [string];
          const s = sagas.get(id);
          return { rows: s ? [s] : [], rowCount: s ? 1 : 0 };
        }
        if (sql.includes('SELECT id FROM users WHERE id = $1')) {
          const [uid] = params as [string];
          const u = users.get(uid);
          return { rows: u ? [{ id: uid }] : [], rowCount: u ? 1 : 0 };
        }
        if (sql.includes('UPDATE users')) {
          const [uid, status] = params as [string, string];
          const u = users.get(uid);
          if (u) u.status = status;
          return { rows: u ? [{ id: uid }] : [], rowCount: u ? 1 : 0 };
        }
        if (sql.includes('DELETE FROM users')) {
          const [uid] = params as [string];
          users.delete(uid);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('UPDATE account_sagas')) {
          const id = params[0] as string;
          const s = sagas.get(id)!;
          if (sql.includes("state = 'COMPLETED'")) s.state = 'COMPLETED';
          if (sql.includes("state = 'USER_DELETED_FINALIZE_SENT'"))
            s.state = 'USER_DELETED_FINALIZE_SENT';
          if (sql.includes("state = 'HARD_DELETE_FINALIZE_FAILED_RECOVERABLE'"))
            s.state = 'HARD_DELETE_FINALIZE_FAILED_RECOVERABLE';
          if (sql.includes("state = 'COMPENSATING'")) s.state = 'COMPENSATING';
          if (sql.includes("state = 'COMPENSATED'")) s.state = 'COMPENSATED';
          if (sql.includes("state = 'FAILED'")) s.state = 'FAILED';
          return { rows: [], rowCount: 1 };
        }
        return runQuery(sql, params);
      }),
    };
    const inboxDb = {
      withTransaction: jest.fn(
        async (fn: (c: typeof inboxClient) => Promise<unknown>) =>
          fn(inboxClient),
      ),
    } as unknown as DatabaseService;

    const mockOutbox = new OutboxService(inboxDb);
    jest.spyOn(mockOutbox, 'triggerImmediateFlush').mockResolvedValue(0);

    const sagaController = new UsersSagaController(inboxDb, mockOutbox);
    const retryPublishSpy = jest
      .spyOn(
        sagaController as unknown as {
          publishDelayedRetryWithConfirm: (
            content: Buffer,
            options: Record<string, unknown>,
          ) => Promise<void>;
        },
        'publishDelayedRetryWithConfirm',
      )
      .mockResolvedValue(undefined);
    const ack = jest.fn();
    const nack = jest.fn();
    const ctx = {
      getChannelRef: () => ({ ack, nack }),
      getMessage: () => ({
        content: Buffer.from('{"payload":{}}'),
        properties: {
          headers: {},
          messageId: 'm-user-1',
          correlationId: 'c-user-1',
          contentType: 'application/json',
        },
      }),
    } as unknown as RmqContext;

    const replyId = randomUUID();
    await sagaController.handleAuthDeactivated(
      {
        eventId: replyId,
        eventType: 'user.account.auth_deactivated.v1',
        version: '1.0',
        timestamp: new Date().toISOString(),
        producer: 'auth-service',
        correlationId: 'corr-1',
        causationId: replyId,
        idempotencyKey: 'reply-1',
        payload: {
          sagaId,
          userId,
          sagaGeneration: 1,
          previousCredentialStatus: 'ACTIVE',
          revokedSessionCount: 1,
        },
      },
      ctx,
    );

    expect(users.get(userId)?.status).toBe('DEACTIVATED');
    expect(sagas.get(sagaId)?.state).toBe('COMPLETED');
    expect(
      outboxRows.some((r) => r.event_type === 'auth.account.complete_saga.v1'),
    ).toBe(true);
    expect(ack).toHaveBeenCalledTimes(1);

    // Non-retryable corrupt reply -> user_dlq
    await sagaController.handleAuthDeactivated(
      {
        eventId: 'bad-uuid',
        eventType: 'user.account.auth_deactivated.v1',
        version: '1.0',
        timestamp: new Date().toISOString(),
        producer: 'auth-service',
        correlationId: 'corr-bad',
        causationId: 'x',
        idempotencyKey: 'k',
        payload: { sagaId, userId, sagaGeneration: 1 },
      },
      ctx,
    );
    expect(nack).toHaveBeenCalledWith(expect.anything(), false, false);

    // H-3: Delayed retry with publisher confirm before ACK, and NO ACK if confirm fails
    ack.mockClear();
    nack.mockClear();
    retryPublishSpy.mockClear();
    jest
      .spyOn(sagaController, 'processAuthDeactivated')
      .mockRejectedValueOnce(new Error('transient user_db failure'));
    const transientCtx = {
      getChannelRef: () => ({ ack, nack }),
      getMessage: () => ({
        content: Buffer.from('{"payload":{}}'),
        properties: {
          headers: { 'x-retry-count': 1 },
          messageId: 'm-user-2',
          correlationId: 'c-user-2',
        },
      }),
    } as unknown as RmqContext;
    await sagaController.handleAuthDeactivated(
      {
        eventId: randomUUID(),
        eventType: 'user.account.auth_deactivated.v1',
        version: '1.0',
        timestamp: new Date().toISOString(),
        producer: 'auth-service',
        correlationId: 'c-user-2',
        causationId: 'x',
        idempotencyKey: 'k2',
        payload: { sagaId, userId, sagaGeneration: 1 },
      },
      transientCtx,
    );
    expect(retryPublishSpy).toHaveBeenCalledWith(
      expect.any(Buffer),
      expect.objectContaining({
        persistent: true,
        expiration: '2000',
        headers: expect.objectContaining({ 'x-retry-count': 2 }),
      }),
    );
    expect(ack).toHaveBeenCalledTimes(1);

    ack.mockClear();
    nack.mockClear();
    retryPublishSpy.mockRejectedValueOnce(new Error('confirm failed'));
    jest
      .spyOn(sagaController, 'processAuthDeactivated')
      .mockRejectedValueOnce(new Error('transient user_db failure'));
    await sagaController.handleAuthDeactivated(
      {
        eventId: randomUUID(),
        eventType: 'user.account.auth_deactivated.v1',
        version: '1.0',
        timestamp: new Date().toISOString(),
        producer: 'auth-service',
        correlationId: 'c-user-2',
        causationId: 'x',
        idempotencyKey: 'k3',
        payload: { sagaId, userId, sagaGeneration: 1 },
      },
      transientCtx,
    );
    expect(ack).not.toHaveBeenCalled();
    expect(nack).toHaveBeenCalledWith(expect.anything(), false, true);

    // OutboxService claim/lease outside DB transaction + DEAD_LETTERED + pendingFlushRequested
    let insideTx = false;
    let publishedOutsideTx = true;
    const dlOutboxUpdates: string[] = [];
    const dlDb = {
      withTransaction: jest.fn(async (fn: (c: unknown) => Promise<unknown>) => {
        insideTx = true;
        try {
          return await fn({
            query: async (sql: string) => {
              if (sql.includes('WITH due AS')) {
                return {
                  rows: [
                    {
                      id: randomUUID(),
                      event_type: 'auth.account.deactivate.v1',
                      payload: {},
                      status: 'PENDING',
                      attempts: 4,
                      max_attempts: 5,
                      correlation_id: 'corr-dl',
                      aggregate_id: userId,
                      lease_owner: 'worker-test',
                    },
                  ],
                };
              }
              dlOutboxUpdates.push(sql);
              return { rows: [] };
            },
          });
        } finally {
          insideTx = false;
        }
      }),
    } as unknown as DatabaseService;

    const dlOutbox = new OutboxService(dlDb);
    jest
      .spyOn(
        dlOutbox as unknown as { publishEvent: () => Promise<void> },
        'publishEvent',
      )
      .mockImplementation(async () => {
        if (insideTx) {
          publishedOutsideTx = false;
        }
        throw new Error('broker offline');
      });
    await dlOutbox.processPendingEvents();
    expect(publishedOutsideTx).toBe(true);
    expect(dlOutboxUpdates[0]).toContain("status = 'DEAD_LETTERED'");

    // SagaTimeoutSweeper marks expired Sagas TIMED_OUT_REQUIRES_OPS
    const sweeperUpdates: string[] = [];
    const sweeperDb = {
      withTransaction: jest.fn(async (fn: (c: unknown) => Promise<unknown>) =>
        fn({
          query: async (sql: string) => {
            if (sql.includes('FROM account_sagas')) {
              return {
                rows: [
                  {
                    id: sagaId,
                    user_id: userId,
                    saga_type: 'HARD_DELETE',
                    state: 'USER_DELETED_FINALIZE_SENT',
                    correlation_id: 'corr-to',
                  },
                ],
              };
            }
            sweeperUpdates.push(sql);
            return { rows: [] };
          },
        }),
      ),
    } as unknown as DatabaseService;

    const sweeper = new SagaTimeoutSweeper(sweeperDb);
    expect(await sweeper.sweepExpiredSagas()).toBe(1);
    expect(sweeperUpdates[0]).toContain("state = 'TIMED_OUT_REQUIRES_OPS'");
    expect(NonRetryableUserSagaError).toBeDefined();

    // C-1 Forward recovery tests (In-Memory Tx):
    // 1) HARD_DELETE_FINALIZE_FAILED_RECOVERABLE & TIMED_OUT_REQUIRES_OPS recover without incrementing saga_generation
    const hdUserId = randomUUID();
    const hdSagaId = randomUUID();
    sagas.set(hdSagaId, {
      id: hdSagaId,
      user_id: hdUserId,
      saga_generation: 3,
      saga_type: 'HARD_DELETE',
      policy: 'hard_delete',
      state: 'USER_DELETED_FINALIZE_SENT',
      previous_user_status: 'ACTIVE',
      previous_credential_status: 'ACTIVE',
      initiated_by: hdUserId,
      correlation_id: 'corr-hd',
      idempotency_key: null,
      request_hash: null,
      last_error: null,
      expires_at: new Date(Date.now() + 300_000),
      created_at: new Date(),
      updated_at: new Date(),
      completed_at: null,
    });

    // auth_failed past irreversible boundary -> HARD_DELETE_FINALIZE_FAILED_RECOVERABLE, never recreates user
    await sagaController.processAuthFailed({
      eventId: randomUUID(),
      eventType: 'user.account.auth_failed.v1',
      version: '1.0',
      timestamp: new Date().toISOString(),
      producer: 'auth-service',
      correlationId: 'corr-hd-fail',
      causationId: 'c-hd',
      idempotencyKey: 'reply-fail',
      payload: {
        sagaId: hdSagaId,
        userId: hdUserId,
        sagaGeneration: 3,
        errorCode: 'AUTH_FINALIZE_TRANSIENT_DLQ',
      },
    });
    expect(sagas.get(hdSagaId)?.state).toBe(
      'HARD_DELETE_FINALIZE_FAILED_RECOVERABLE',
    );
    expect(users.has(hdUserId)).toBe(false);

    // Compensation must be rejected after irreversible boundary
    await expect(
      sagaController.processAuthCompensated({
        eventId: randomUUID(),
        eventType: 'user.account.compensated.v1',
        version: '1.0',
        timestamp: new Date().toISOString(),
        producer: 'auth-service',
        correlationId: 'corr-comp-rej',
        causationId: 'c1',
        idempotencyKey: 'comp-rej',
        payload: { sagaId: hdSagaId, userId: hdUserId, sagaGeneration: 3 },
      }),
    ).rejects.toThrow(NonRetryableUserSagaError);

    // Delayed or automatically retried user.account.hard_deleted.v1 from TIMED_OUT_REQUIRES_OPS / FAILED_RECOVERABLE completes Saga & enqueues complete_saga
    sagas.get(hdSagaId)!.state = 'TIMED_OUT_REQUIRES_OPS';
    await sagaController.processHardDeleted({
      eventId: randomUUID(),
      eventType: 'user.account.hard_deleted.v1',
      version: '1.0',
      timestamp: new Date().toISOString(),
      producer: 'auth-service',
      correlationId: 'corr-rec-1',
      causationId: 'c2',
      idempotencyKey: 'reply-hd-done',
      payload: { sagaId: hdSagaId, userId: hdUserId, sagaGeneration: 3 },
    });
    expect(sagas.get(hdSagaId)?.state).toBe('COMPLETED');
    expect(users.has(hdUserId)).toBe(false);

    // H-1: Concurrent same-Idempotency-Key where pre-lock read missed but FOR UPDATE re-check catches winner
    const raceUserId = randomUUID();
    const raceWinnerSagaId = randomUUID();
    const racePrincipal = { sub: raceUserId, jti: randomUUID(), permissions: [] };
    users.set(raceUserId, {
      id: raceUserId,
      status: 'PENDING_DELETION',
      version: 2,
      deactivated_at: null,
      deleted_at: null,
    });
    let idempotencyCall = 0;
    const raceClient = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('FROM account_sagas') && sql.includes('idempotency_key = $3')) {
          idempotencyCall += 1;
          if (idempotencyCall === 1) {
            return { rows: [], rowCount: 0 };
          }
          return {
            rows: [
              {
                id: raceWinnerSagaId,
                user_id: raceUserId,
                saga_generation: 1,
                saga_type: 'DEACTIVATE',
                policy: 'soft_delete',
                state: 'AUTH_COMMAND_SENT',
                previous_user_status: 'ACTIVE',
                previous_credential_status: null,
                initiated_by: raceUserId,
                correlation_id: 'corr-win',
                idempotency_key: 'race-key-1',
                request_hash: (
                  lifecycleService as unknown as {
                    computeRequestHash: (t: string, u: string) => string;
                  }
                ).computeRequestHash('DEACTIVATE', raceUserId),
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('FROM users') && sql.includes('FOR UPDATE')) {
          return { rows: [users.get(raceUserId)], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const raceSvc = new UsersLifecycleService(
      {
        query: mockDb.query,
        withTransaction: jest.fn(async (fn: (c: typeof raceClient) => Promise<unknown>) =>
          fn(raceClient),
        ),
      } as unknown as DatabaseService,
      new AccountPolicyConfig(),
      mockOutbox,
    );
    const raceRes = await raceSvc.initiateDeactivation({
      userId: raceUserId,
      principal: racePrincipal,
      correlationId: 'corr-race-loser',
      idempotencyKeyHeader: 'race-key-1',
    });
    expect(raceRes).toEqual({
      success: true,
      message: 'Account deactivation initiated',
      data: {
        userId: raceUserId,
        status: 'PENDING_DEACTIVATION',
      },
    });
    expect(idempotencyCall).toBe(2);
  });
});

describePg('REQ-15 User Service — Concurrency, Irreversible Boundary, Outbox DLQ & Timeout Sweeper (Live PG)', () => {
  const pgHost = process.env.PG_HOST || 'localhost';
  const adminUrl =
    process.env.PG_ADMIN_DATABASE_URL ||
    `postgresql://app:app@${pgHost}:5432/postgres`;
  const testDbName = `user_db_saga_test_${Date.now()}`;
  const testDbUrl = `postgresql://app:app@${pgHost}:5432/${testDbName}`;

  let adminPool: Pool;
  let db: DatabaseService;
  let lifecycleService: UsersLifecycleService;
  let sagaController: UsersSagaController;
  let outboxService: OutboxService;
  let sweeper: SagaTimeoutSweeper;
  const originalDbUrl = process.env.DATABASE_URL;
  const originalPolicy = process.env.ACCOUNT_DELETE_POLICY;
  const originalDisablePoller = process.env.DISABLE_OUTBOX_POLLER;

  beforeAll(async () => {
    process.env.ACCOUNT_DELETE_POLICY = 'hard_delete';
    process.env.DISABLE_OUTBOX_POLLER = 'true';

    adminPool = new Pool({ connectionString: adminUrl });
    await adminPool.query(`CREATE DATABASE ${testDbName}`);
    process.env.DATABASE_URL = testDbUrl;

    db = new DatabaseService();
    await db.onModuleInit();

    const moduleRef = await Test.createTestingModule({
      controllers: [UsersSagaController],
      providers: [
        AccountPolicyConfig,
        { provide: DatabaseService, useValue: db },
        OutboxService,
        UsersLifecycleService,
        SagaTimeoutSweeper,
      ],
    }).compile();

    lifecycleService = moduleRef.get(UsersLifecycleService);
    sagaController = moduleRef.get(UsersSagaController);
    outboxService = moduleRef.get(OutboxService);
    sweeper = moduleRef.get(SagaTimeoutSweeper);
  });

  afterAll(async () => {
    if (db) {
      await db.onModuleDestroy();
    }
    process.env.DATABASE_URL = originalDbUrl;
    process.env.ACCOUNT_DELETE_POLICY = originalPolicy;
    process.env.DISABLE_OUTBOX_POLLER = originalDisablePoller;
    if (adminPool) {
      await adminPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [testDbName],
      );
      await adminPool.query(`DROP DATABASE IF EXISTS ${testDbName}`);
      await adminPool.end();
    }
  });

  it('prevents concurrent Sagas, enforces irreversible hard-delete boundary, emits complete_saga, and marks timed-out Sagas without restoring ACTIVE', async () => {
    const userId = randomUUID();
    await db.query(
      `INSERT INTO users (id, name, email, credential_id, status)
       VALUES ($1, 'PG Saga User', $2, $3, 'ACTIVE')`,
      [userId, `${userId}@example.test`, randomUUID()],
    );

    const principal = {
      sub: userId,
      jti: randomUUID(),
      permissions: [],
    };

    // Two simultaneous requests with SAME Idempotency-Key -> BOTH succeed with exact SAME sagaId (H-1)
    const idemSameKey = 'pg-idem-same-key-1';
    const [idem1, idem2] = await Promise.all([
      lifecycleService.initiateDeletion({
        userId,
        principal,
        correlationId: 'conc-idem-1',
        idempotencyKeyHeader: idemSameKey,
      }),
      lifecycleService.initiateDeletion({
        userId,
        principal,
        correlationId: 'conc-idem-2',
        idempotencyKeyHeader: idemSameKey,
      }),
    ]);
    expect(idem1).toEqual({
      success: true,
      message: 'Account deletion initiated',
      data: {
        userId,
        status: 'PENDING_DELETION',
      },
    });
    expect(idem2).toEqual({
      success: true,
      message: 'Account deletion initiated',
      data: {
        userId,
        status: 'PENDING_DELETION',
      },
    });
    const idemSagas = await db.query<{ id: string }>(
      `SELECT id FROM account_sagas WHERE user_id = $1`,
      [userId],
    );
    expect(idemSagas.rows).toHaveLength(1);
    const sagaId = idemSagas.rows[0].id;

    // Different Idempotency-Key on same user while active -> 409 Conflict
    await expect(
      lifecycleService.initiateDeletion({
        userId,
        principal,
        correlationId: 'conc-diff-key',
        idempotencyKeyHeader: 'pg-idem-different-key',
      }),
    ).rejects.toThrow(/in progress/i);

    // Same Idempotency-Key with different payload -> 409 IDEMPOTENCY_KEY_CONFLICT
    await expect(
      lifecycleService.initiateDeletion({
        userId,
        principal,
        correlationId: 'conc-diff-payload',
        idempotencyKeyHeader: idemSameKey,
        reasonCode: 'ADMIN_ACTION',
      }),
    ).rejects.toThrow(/Idempotency-Key/);

    // Simulate hard_delete_prepared reply -> permanently deletes users row & enqueues finalize_hard_delete
    await sagaController.processHardDeletePrepared({
      eventId: randomUUID(),
      eventType: 'user.account.hard_delete_prepared.v1',
      version: '1.0',
      timestamp: new Date().toISOString(),
      producer: 'auth-service',
      correlationId: 'conc-1',
      causationId: 'c1',
      idempotencyKey: `reply:${sagaId}:prep`,
      payload: {
        sagaId,
        userId,
        sagaGeneration: 1,
        previousCredentialStatus: 'ACTIVE',
      },
    });

    expect(
      (await db.query(`SELECT id FROM users WHERE id = $1`, [userId])).rows,
    ).toHaveLength(0);

    // If timeout sweeper sees expired irreversible Saga -> sets TIMED_OUT_REQUIRES_OPS and never recreates user
    await db.query(
      `UPDATE account_sagas SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`,
      [sagaId],
    );
    expect(await sweeper.sweepExpiredSagas()).toBe(1);
    const timedOut = await db.query<{ state: string }>(
      `SELECT state FROM account_sagas WHERE id = $1`,
      [sagaId],
    );
    expect(timedOut.rows[0]?.state).toBe('TIMED_OUT_REQUIRES_OPS');
    expect(
      (await db.query(`SELECT id FROM users WHERE id = $1`, [userId])).rows,
    ).toHaveLength(0);
    // H-4 verification: TIMED_OUT_REQUIRES_OPS blocks a second active Saga in uq_account_sagas_active_user
    await expect(
      db.query(
        `INSERT INTO account_sagas (
           id, user_id, saga_generation, saga_type, policy, state,
           previous_user_status, initiated_by, correlation_id, expires_at
         ) VALUES ($1, $2, 2, 'DEACTIVATE', 'soft_delete', 'AUTH_COMMAND_SENT',
           'ACTIVE', $3, 'corr-block', NOW() + INTERVAL '5 minutes')`,
        [randomUUID(), userId, userId],
      ),
    ).rejects.toThrow(/uq_account_sagas_active_user/);

    // Delayed/retried hard_deleted reply automatically completes the TIMED_OUT_REQUIRES_OPS hard-delete Saga cleanly
    await sagaController.processHardDeleted({
      eventId: randomUUID(),
      eventType: 'user.account.hard_deleted.v1',
      version: '1.0',
      timestamp: new Date().toISOString(),
      producer: 'auth-service',
      correlationId: 'pg-hd-complete-1',
      causationId: 'c2',
      idempotencyKey: `reply:${sagaId}:hd-done`,
      payload: { sagaId, userId, sagaGeneration: 1 },
    });
    expect(
      (await db.query<{ state: string }>(`SELECT state FROM account_sagas WHERE id = $1`, [sagaId]))
        .rows[0]?.state,
    ).toBe('COMPLETED');
    expect(outboxService).toBeDefined();
  });

  it('executes live PG reactivation workflow, idempotency, compensation back to DEACTIVATED, and audit recording', async () => {
    const reactUserId = randomUUID();
    await db.query(
      `INSERT INTO users (id, name, email, credential_id, status, deactivated_at)
       VALUES ($1, 'PG React User', $2, $3, 'DEACTIVATED', NOW())`,
      [reactUserId, `${reactUserId}@example.test`, randomUUID()],
    );

    const adminPrincipal = {
      sub: randomUUID(),
      jti: randomUUID(),
      permissions: ['user.reactivate'],
    };

    const react1 = await lifecycleService.initiateReactivation({
      userId: reactUserId,
      principal: adminPrincipal,
      correlationId: 'pg-react-1',
      idempotencyKeyHeader: 'pg-react-idem-1',
      reasonCode: 'ADMIN_ACTION',
    });
    expect(react1).toEqual({
      success: true,
      message: 'Account reactivation initiated',
      data: {
        userId: reactUserId,
        status: 'PENDING_REACTIVATION',
      },
    });
    const pendingReactUser = await db.query<{ status: string }>(
      `SELECT status FROM users WHERE id = $1`,
      [reactUserId],
    );
    expect(pendingReactUser.rows[0]?.status).toBe('PENDING_REACTIVATION');

    const reactReplay = await lifecycleService.initiateReactivation({
      userId: reactUserId,
      principal: adminPrincipal,
      correlationId: 'pg-react-replay',
      idempotencyKeyHeader: 'pg-react-idem-1',
      reasonCode: 'ADMIN_ACTION',
    });
    expect(reactReplay).toEqual({
      success: true,
      message: 'Account reactivation initiated',
      data: {
        userId: reactUserId,
        status: 'PENDING_REACTIVATION',
      },
    });

    const react1SagaRes = await db.query<{ id: string }>(
      `SELECT id FROM account_sagas WHERE user_id = $1 ORDER BY saga_generation ASC`,
      [reactUserId],
    );
    expect(react1SagaRes.rows).toHaveLength(1);
    const react1SagaId = react1SagaRes.rows[0].id;

    // Partial failure reply restores DEACTIVATED before auth mutation
    await sagaController.processAuthFailed({
      eventId: randomUUID(),
      eventType: 'user.account.auth_failed.v1',
      version: '1.0',
      timestamp: new Date().toISOString(),
      producer: 'auth-service',
      correlationId: 'pg-react-1',
      causationId: 'c-fail',
      idempotencyKey: `reply:${react1SagaId}:fail`,
      payload: {
        sagaId: react1SagaId,
        userId: reactUserId,
        sagaGeneration: 1,
        errorCode: 'TRANSIENT_FAILURE',
        previousCredentialStatus: null,
      },
    });
    const afterFailUser = await db.query<{ status: string }>(
      `SELECT status FROM users WHERE id = $1`,
      [reactUserId],
    );
    expect(afterFailUser.rows[0]?.status).toBe('DEACTIVATED');

    // Retry reactivation cleanly (gen=2) and complete via processAuthReactivated
    const react2 = await lifecycleService.initiateReactivation({
      userId: reactUserId,
      principal: adminPrincipal,
      correlationId: 'pg-react-2',
      idempotencyKeyHeader: 'pg-react-idem-2',
      reasonCode: 'USER_REQUESTED',
    });
    expect(react2).toEqual({
      success: true,
      message: 'Account reactivation initiated',
      data: {
        userId: reactUserId,
        status: 'PENDING_REACTIVATION',
      },
    });
    const react2SagaRes = await db.query<{ id: string }>(
      `SELECT id FROM account_sagas WHERE user_id = $1 AND saga_generation = 2`,
      [reactUserId],
    );
    const react2SagaId = react2SagaRes.rows[0].id;
    await sagaController.processAuthReactivated({
      eventId: randomUUID(),
      eventType: 'user.account.auth_reactivated.v1',
      version: '1.0',
      timestamp: new Date().toISOString(),
      producer: 'auth-service',
      correlationId: 'pg-react-2',
      causationId: 'c-ok',
      idempotencyKey: `reply:${react2SagaId}:reactivated`,
      payload: {
        sagaId: react2SagaId,
        userId: reactUserId,
        sagaGeneration: 2,
        previousCredentialStatus: 'DEACTIVATED',
      },
    });

    const reactivatedUser = await db.query<{
      status: string;
      deactivated_at: Date | null;
      reactivated_at: Date | null;
    }>(
      `SELECT status, deactivated_at, reactivated_at FROM users WHERE id = $1`,
      [reactUserId],
    );
    expect(reactivatedUser.rows[0]?.status).toBe('ACTIVE');
    expect(reactivatedUser.rows[0]?.deactivated_at).toBeNull();
    expect(reactivatedUser.rows[0]?.reactivated_at).not.toBeNull();

    const auditSaga = await db.query<{
      saga_type: string;
      state: string;
      reason_code: string;
      initiated_by: string;
      correlation_id: string;
    }>(
      `SELECT saga_type, state, reason_code, initiated_by, correlation_id FROM account_sagas WHERE id = $1`,
      [react2SagaId],
    );
    expect(auditSaga.rows[0]).toEqual({
      saga_type: 'REACTIVATE',
      state: 'COMPLETED',
      reason_code: 'USER_REQUESTED',
      initiated_by: adminPrincipal.sub,
      correlation_id: 'pg-react-2',
    });

    const completeOutbox = await db.query<{ event_type: string }>(
      `SELECT event_type FROM outbox WHERE aggregate_id = $1 AND event_type = 'auth.account.complete_saga.v1'`,
      [reactUserId],
    );
    expect(completeOutbox.rows.length).toBeGreaterThanOrEqual(1);
  });
});
