import { randomUUID } from 'crypto';
import * as amqp from 'amqplib';
import { Pool } from 'pg';

const runLiveE2e = process.env.RUN_LIVE_E2E === 'true';
const describeLive = runLiveE2e ? describe : describe.skip;

/**
 * Cross-service live HTTP + PostgreSQL + RabbitMQ E2E suite (REQ-15 & REQ-16).
 * Requires running user_service (USER_SERVICE_URL), auth_service (AUTH_SERVICE_URL),
 * PostgreSQL (USER_DATABASE_URL / AUTH_DATABASE_URL), and RabbitMQ (RABBITMQ_URL).
 */
describeLive('REQ-15/REQ-16 Cross-Service Live E2E (User Service <-> RabbitMQ <-> Auth Service)', () => {
  const userBaseUrl = process.env.USER_SERVICE_URL || 'http://localhost:3000';
  const authBaseUrl = process.env.AUTH_SERVICE_URL || 'http://localhost:3001';
  const rabbitUrl = process.env.RABBITMQ_URL || 'amqp://guest:guest@localhost:5672';
  const serviceToken =
    process.env.INTROSPECTION_SERVICE_TOKEN ||
    'change-me-shared-internal-service-secret';

  let userPool: Pool;
  let authPool: Pool;
  let rmqConn: amqp.ChannelModel;
  let rmqChannel: amqp.Channel;

  beforeAll(async () => {
    userPool = new Pool({
      connectionString:
        process.env.USER_DATABASE_URL ||
        'postgresql://app:app@localhost:5432/user_db',
    });
    authPool = new Pool({
      connectionString:
        process.env.AUTH_DATABASE_URL ||
        'postgresql://app:app@localhost:5432/auth_db',
    });
    rmqConn = await amqp.connect(rabbitUrl);
    rmqChannel = await rmqConn.createChannel();
  });

  afterAll(async () => {
    await rmqChannel?.close();
    await rmqConn?.close();
    await userPool?.end();
    await authPool?.end();
  });

  async function waitForLatestSaga(
    userId: string,
    sagaType: string,
    expectedStates: string[],
    timeoutMs = 15_000,
  ) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await userPool.query<{ id: string; state: string; reason_code: string | null }>(
        `SELECT id, state, reason_code
         FROM account_sagas
         WHERE user_id = $1 AND saga_type = $2
         ORDER BY saga_generation DESC
         LIMIT 1`,
        [userId, sagaType],
      );
      if (res.rows[0] && expectedStates.includes(res.rows[0].state)) {
        return res.rows[0];
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`Timed out waiting for ${sagaType} user=${userId} -> ${expectedStates.join(',')}`);
  }

  it('verifies deactivation, removed Saga Status API (404), single-use self-service reactivation, old JWT staying invalid, fresh login, and fence release', async () => {
    const email = `e2e.react.${randomUUID()}@example.test`;
    const password = 'Password123!';
    const reg = await fetch(`${userBaseUrl}/users/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'E2E Reactivation User', email, password }),
    });
    expect(reg.ok).toBe(true);
    const { user } = (await reg.json()) as { user: { id: string } };

    const loginRes = await fetch(`${authBaseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const { accessToken: oldAccessToken } = (await loginRes.json()) as {
      accessToken: string;
    };

    const idemKey = `e2e-deact-${randomUUID()}`;
    const [d1, d2] = await Promise.all([
      fetch(`${userBaseUrl}/v1/users/${user.id}/deactivate`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${oldAccessToken}`,
          'Idempotency-Key': idemKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reasonCode: 'USER_REQUESTED' }),
      }),
      fetch(`${userBaseUrl}/v1/users/${user.id}/deactivate`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${oldAccessToken}`,
          'Idempotency-Key': idemKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reasonCode: 'USER_REQUESTED' }),
      }),
    ]);

    expect(d1.status).toBe(202);
    expect(d2.status).toBe(202);
    const b1 = (await d1.json()) as {
      success: boolean;
      message: string;
      data?: Record<string, unknown>;
    };
    const b2 = (await d2.json()) as {
      success: boolean;
      message: string;
      data?: Record<string, unknown>;
    };
    expect(b1).toEqual({
      success: true,
      message: 'Account deactivation initiated',
      data: {
        userId: user.id,
        status: 'PENDING_DEACTIVATION',
      },
    });
    expect(b2).toEqual({
      success: true,
      message: 'Account deactivation initiated',
      data: {
        userId: user.id,
        status: 'PENDING_DEACTIVATION',
      },
    });
    expect(b1.data?.sagaId).toBeUndefined();
    expect(b1.data?.policy).toBeUndefined();
    expect(b1.data?.sagaState).toBeUndefined();

    const deactSagas = await userPool.query<{ id: string }>(
      `SELECT id FROM account_sagas WHERE user_id = $1 AND saga_type = 'DEACTIVATE'`,
      [user.id],
    );
    expect(deactSagas.rows).toHaveLength(1);
    const deactSagaId = deactSagas.rows[0].id;

    // Removed Saga Status API and manual Hard Delete Recovery endpoints both return 404
    const removedStatusRes = await fetch(
      `${userBaseUrl}/v1/users/${user.id}/sagas/${deactSagaId}`,
      { headers: { 'X-Saga-Status-Token': 'obsolete.token' } },
    );
    expect(removedStatusRes.status).toBe(404);

    const removedRecoverRes = await fetch(
      `${userBaseUrl}/v1/users/${user.id}/sagas/${deactSagaId}/recover`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${oldAccessToken}` },
      },
    );
    expect(removedRecoverRes.status).toBe(404);

    const finalDeact = await waitForLatestSaga(user.id, 'DEACTIVATE', ['COMPLETED']);
    expect(finalDeact.state).toBe('COMPLETED');

    // Old JWT is revoked and regular login is blocked while deactivated
    const introDeact = await fetch(`${authBaseUrl}/auth/tokens/introspect`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-service-token': serviceToken,
      },
      body: JSON.stringify({ token: oldAccessToken }),
    });
    expect((await introDeact.json()) as { active: boolean }).toEqual({
      active: false,
    });

    const blockedLogin = await fetch(`${authBaseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    expect(blockedLogin.status).toBe(401);

    // Self-service owner obtains short-lived single-use reactivation token
    const reactTokRes = await fetch(`${authBaseUrl}/auth/reactivation-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    expect(reactTokRes.status).toBe(200);
    const { reactivationToken } = (await reactTokRes.json()) as {
      reactivationToken: string;
    };

    // Reactivation token cannot be used on non-reactivation endpoints (e.g. /deactivate)
    const abusedRes = await fetch(`${userBaseUrl}/v1/users/${user.id}/deactivate`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${reactivationToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reasonCode: 'USER_REQUESTED' }),
    });
    expect(abusedRes.status).toBe(401);

    // Call POST /v1/users/:userId/reactivate with single-use reactivationToken
    const reactRes = await fetch(`${userBaseUrl}/v1/users/${user.id}/reactivate`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${reactivationToken}`,
        'Idempotency-Key': `e2e-react-${randomUUID()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reasonCode: 'USER_REQUESTED' }),
    });
    expect(reactRes.status).toBe(202);
    const reactBody = (await reactRes.json()) as {
      success: boolean;
      message: string;
      data?: Record<string, unknown>;
    };
    expect(reactBody).toEqual({
      success: true,
      message: 'Account reactivation initiated',
      data: {
        userId: user.id,
        status: 'PENDING_REACTIVATION',
      },
    });
    expect(reactBody.data?.sagaId).toBeUndefined();
    expect(reactBody.data?.policy).toBeUndefined();
    expect(reactBody.data?.sagaState).toBeUndefined();

    // Reusing the single-use reactivation token must be rejected
    const reuseRes = await fetch(`${userBaseUrl}/v1/users/${user.id}/reactivate`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${reactivationToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reasonCode: 'USER_REQUESTED' }),
    });
    expect(reuseRes.status).toBe(401);

    const finalReact = await waitForLatestSaga(user.id, 'REACTIVATE', ['COMPLETED']);
    expect(finalReact.state).toBe('COMPLETED');
    expect(finalReact.reason_code).toBe('USER_REQUESTED');

    // User profile restored to ACTIVE with reactivated_at set and deactivated_at cleared
    const userRow = await userPool.query<{
      status: string;
      deactivated_at: Date | null;
      reactivated_at: Date | null;
    }>(
      `SELECT status, deactivated_at, reactivated_at FROM users WHERE id = $1`,
      [user.id],
    );
    expect(userRow.rows[0]?.status).toBe('ACTIVE');
    expect(userRow.rows[0]?.deactivated_at).toBeNull();
    expect(userRow.rows[0]?.reactivated_at).not.toBeNull();

    // Old pre-deactivation JWT remains permanently invalid after reactivation
    const introOldAfterReact = await fetch(`${authBaseUrl}/auth/tokens/introspect`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-service-token': serviceToken,
      },
      body: JSON.stringify({ token: oldAccessToken }),
    });
    expect((await introOldAfterReact.json()) as { active: boolean }).toEqual({
      active: false,
    });

    // Fresh login succeeds after reactivation
    const freshLogin = await fetch(`${authBaseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    expect(freshLogin.status).toBe(201);
    const { accessToken: newAccessToken } = (await freshLogin.json()) as {
      accessToken: string;
    };
    const introFresh = await fetch(`${authBaseUrl}/auth/tokens/introspect`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-service-token': serviceToken,
      },
      body: JSON.stringify({ token: newAccessToken }),
    });
    expect(((await introFresh.json()) as { active: boolean }).active).toBe(true);

    // Explicit fence release check in auth_db
    await new Promise((r) => setTimeout(r, 1000));
    const fence = await authPool.query<{ active_saga_id: string | null }>(
      `SELECT active_saga_id FROM auth_user_saga_fence WHERE user_id = $1`,
      [user.id],
    );
    expect(fence.rows[0]?.active_saga_id).toBeNull();

    // Soft-delete the active user and verify DELETED accounts & absent accounts cannot be reactivated
    const delRes = await fetch(`${userBaseUrl}/v1/users/${user.id}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${newAccessToken}`,
        'Idempotency-Key': `e2e-softdel-${randomUUID()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reasonCode: 'USER_REQUESTED' }),
    });
    expect(delRes.status).toBe(202);
    const delBody = (await delRes.json()) as {
      success: boolean;
      message: string;
      data?: Record<string, unknown>;
    };
    expect(delBody).toEqual({
      success: true,
      message: 'Account deletion initiated',
      data: {
        userId: user.id,
        status: 'PENDING_DELETION',
      },
    });
    expect(delBody.data?.sagaId).toBeUndefined();
    expect(delBody.data?.policy).toBeUndefined();
    expect(delBody.data?.sagaState).toBeUndefined();
    const finalDel = await waitForLatestSaga(user.id, 'SOFT_DELETE', ['COMPLETED']);
    expect(finalDel.state).toBe('COMPLETED');

    // Create an admin holding user.reactivate to attempt reactivating DELETED & absent users
    const adminEmail = `e2e.reactadmin.${randomUUID()}@example.test`;
    const adminReg = await fetch(`${userBaseUrl}/users/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'E2E React Admin', email: adminEmail, password }),
    });
    const { user: adminUser } = (await adminReg.json()) as { user: { id: string } };
    await fetch(`${authBaseUrl}/auth/permissions/grant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-service-token': serviceToken },
      body: JSON.stringify({ userId: adminUser.id, permission: 'user.reactivate' }),
    });
    const adminLogin = await fetch(`${authBaseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password }),
    });
    const { accessToken: adminJwt } = (await adminLogin.json()) as { accessToken: string };

    // Attempting to reactivate DELETED (soft-deleted) account returns 409 Conflict
    const reactDeleted = await fetch(`${userBaseUrl}/v1/users/${user.id}/reactivate`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminJwt}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reasonCode: 'ADMIN_ACTION' }),
    });
    expect(reactDeleted.status).toBe(409);

    // Attempting to reactivate absent/hard-deleted user returns 404 Not Found
    const reactMissing = await fetch(`${userBaseUrl}/v1/users/${randomUUID()}/reactivate`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminJwt}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reasonCode: 'ADMIN_ACTION' }),
    });
    expect(reactMissing.status).toBe(404);
  });

  it('exercises RabbitMQ queues, retry queue, and DLQ reachability for both services', async () => {
    const authQ = await rmqChannel.checkQueue('auth_queue');
    const authRetryQ = await rmqChannel.checkQueue('auth_retry_queue');
    const authDlq = await rmqChannel.checkQueue('auth_dlq');
    const userQ = await rmqChannel.checkQueue('user_queue');
    const userRetryQ = await rmqChannel.checkQueue('user_retry_queue');
    const userDlq = await rmqChannel.checkQueue('user_dlq');

    expect(authQ.queue).toBe('auth_queue');
    expect(authRetryQ.queue).toBe('auth_retry_queue');
    expect(authDlq.queue).toBe('auth_dlq');
    expect(userQ.queue).toBe('user_queue');
    expect(userRetryQ.queue).toBe('user_retry_queue');
    expect(userDlq.queue).toBe('user_dlq');
  });
});
