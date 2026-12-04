import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { RmqContext } from '@nestjs/microservices';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as request from 'supertest';
import { JwtAuthGuard } from '../auth/jwt/jwt-auth.guard';
import {
  JWT_ALGORITHM,
  JWT_DEFAULT_AUDIENCE,
  JWT_DEFAULT_ISSUER,
  JwtAuthService,
} from '../auth/jwt/jwt.service';
import { RevocationService } from '../auth/revocation/revocation.service';
import { DatabaseService } from '../database/database.service';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

interface MockUserRow {
  id: string;
  name: string;
  email: string;
  credential_id: string;
  phone: string | null;
  profile_completed: boolean;
  profile_completed_at: Date | null;
  created_at: Date;
}

class InMemoryUserDatabase {
  users = new Map<string, MockUserRow>();
  processedMessages = new Map<string, { action: string; response: any }>();

  async query(sql: string, params: any[] = []) {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    if (
      normalized.startsWith(
        'SELECT id, name, email, credential_id, phone, profile_completed, profile_completed_at, created_at FROM users WHERE id = $1',
      )
    ) {
      const [id] = params;
      const u = this.users.get(id);
      return u ? { rows: [u], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (normalized.startsWith('UPDATE users SET name = $2')) {
      const [id, name, phone] = params;
      const u = this.users.get(id);
      if (!u) return { rows: [], rowCount: 0 };
      u.name = name;
      u.phone = phone ?? u.phone;
      u.profile_completed = true;
      u.profile_completed_at = u.profile_completed_at ?? new Date();
      return { rows: [u], rowCount: 1 };
    }

    throw new Error(`Unhandled query SQL: ${normalized}`);
  }

  async withTransaction<T>(fn: (client: any) => Promise<T>): Promise<T> {
    const snapshotUsers = new Map(
      Array.from(this.users.entries()).map(([k, v]) => [k, { ...v }]),
    );
    const snapshotMsgs = new Map(this.processedMessages.entries());

    const client = {
      query: async (sql: string, params: any[] = []) => {
        const normalized = sql.replace(/\s+/g, ' ').trim();

        if (
          normalized.startsWith(
            'SELECT response FROM processed_messages WHERE idempotency_key = $1',
          )
        ) {
          const [key] = params;
          const cached = this.processedMessages.get(key);
          return cached
            ? { rows: [{ response: cached.response }], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }

        if (
          normalized.startsWith(
            'SELECT id FROM users WHERE email = $1 OR id = $2',
          )
        ) {
          const [email, id] = params;
          const found = Array.from(this.users.values()).find(
            (u) => u.email === email || u.id === id,
          );
          return found
            ? { rows: [{ id: found.id }], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }

        if (normalized.startsWith('INSERT INTO users')) {
          const [id, name, email, credential_id] = params;
          const row: MockUserRow = {
            id,
            name,
            email,
            credential_id,
            phone: null,
            profile_completed: false,
            profile_completed_at: null,
            created_at: new Date(),
          };
          this.users.set(id, row);
          return { rows: [row], rowCount: 1 };
        }

        if (normalized.startsWith('DELETE FROM users WHERE id = $1')) {
          const [id] = params;
          const existed = this.users.delete(id);
          return { rows: [], rowCount: existed ? 1 : 0 };
        }

        if (normalized.startsWith('INSERT INTO processed_messages')) {
          const [key, action, responseJson] = params;
          this.processedMessages.set(key, {
            action,
            response: JSON.parse(responseJson),
          });
          return { rows: [], rowCount: 1 };
        }

        throw new Error(`Unhandled tx SQL: ${normalized}`);
      },
    };

    try {
      return await fn(client);
    } catch (error) {
      this.users = snapshotUsers;
      this.processedMessages = snapshotMsgs;
      throw error;
    }
  }
}

function createMockRmqContext() {
  const ack = jest.fn();
  const nack = jest.fn();
  const originalMsg = { content: Buffer.from('{}') };
  const ctx = {
    getChannelRef: () => ({ ack, nack }),
    getMessage: () => originalMsg,
  } as unknown as RmqContext;
  return { ctx, ack, nack, originalMsg };
}

describe('User Service OAuth Provisioning, Compensation & Profile Completion', () => {
  let app: INestApplication;
  let controller: UsersController;
  let db: InMemoryUserDatabase;
  let signerJwt: JwtService;

  beforeAll(async () => {
    db = new InMemoryUserDatabase();
    const privateKey = readFileSync(
      join(process.cwd(), '..', 'auth_service', 'keys', 'private.pem'),
      'utf8',
    );
    const publicKey = readFileSync(
      join(process.cwd(), 'keys', 'public.pem'),
      'utf8',
    );

    signerJwt = new JwtService({
      privateKey,
      signOptions: {
        algorithm: JWT_ALGORITHM,
        expiresIn: '15m',
        issuer: JWT_DEFAULT_ISSUER,
        audience: JWT_DEFAULT_AUDIENCE,
      },
    });

    const moduleRef = await Test.createTestingModule({
      imports: [
        JwtModule.register({
          publicKey,
          verifyOptions: {
            algorithms: [JWT_ALGORITHM],
            issuer: JWT_DEFAULT_ISSUER,
            audience: JWT_DEFAULT_AUDIENCE,
          },
        }),
      ],
      controllers: [UsersController],
      providers: [
        UsersService,
        JwtAuthService,
        JwtAuthGuard,
        { provide: DatabaseService, useValue: db },
        {
          provide: 'AUTH_SERVICE',
          useValue: { connect: jest.fn().mockResolvedValue(undefined), close: jest.fn() },
        },
        {
          provide: RevocationService,
          useValue: { isRevoked: jest.fn().mockResolvedValue(false) },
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
    controller = moduleRef.get(UsersController);
  });

  beforeEach(() => {
    db.users.clear();
    db.processedMessages.clear();
  });

  afterAll(async () => {
    await app.close();
  });

  it('provisions OAuth users idempotently with profileCompleted=false and supports delete_oauth_user compensation + DLQ', async () => {
    const userId = randomUUID();
    const credentialId = randomUUID();

    const rmq1 = createMockRmqContext();
    const res1 = await controller.handleCreateOAuthUser(
      {
        userId,
        credentialId,
        email: 'oauth@example.com',
        name: 'OAuth Alice',
        provider: 'facebook',
        idempotencyKey: `oauth-create:${userId}`,
      },
      rmq1.ctx,
    );
    expect(res1.success).toBe(true);
    expect(res1.user?.profileCompleted).toBe(false);
    expect(rmq1.ack).toHaveBeenCalledWith(rmq1.originalMsg);

    // Duplicate RPC message replays cached response idempotently
    const rmq2 = createMockRmqContext();
    const res2 = await controller.handleCreateOAuthUser(
      {
        userId,
        credentialId,
        email: 'oauth@example.com',
        name: 'OAuth Alice',
        provider: 'facebook',
        idempotencyKey: `oauth-create:${userId}`,
      },
      rmq2.ctx,
    );
    expect(res2.idempotentReplay).toBe(true);
    expect(db.users.size).toBe(1);

    // Compensation deletes user idempotently
    const delRmq1 = createMockRmqContext();
    const delRes1 = await controller.handleDeleteOAuthUser(
      { userId, credentialId, idempotencyKey: `delete-oauth:${userId}` },
      delRmq1.ctx,
    );
    expect(delRes1.success).toBe(true);
    expect(delRes1.deletedCount).toBe(1);
    expect(db.users.size).toBe(0);
    expect(delRmq1.ack).toHaveBeenCalledWith(delRmq1.originalMsg);

    const delRmq2 = createMockRmqContext();
    const delRes2 = await controller.handleDeleteOAuthUser(
      { userId, credentialId, idempotencyKey: `delete-oauth:${userId}` },
      delRmq2.ctx,
    );
    expect(delRes2.idempotentReplay).toBe(true);

    // Malformed compensation payload routes to user_dlq via nack(requeue=false)
    const badRmq = createMockRmqContext();
    const badRes = await controller.handleDeleteOAuthUser({}, badRmq.ctx);
    expect(badRes.success).toBe(false);
    expect(badRmq.nack).toHaveBeenCalledWith(badRmq.originalMsg, false, false);
  });

  it('exposes profileCompleted via GET /users/me and completes profile via PATCH /users/me/complete-profile', async () => {
    const userId = randomUUID();
    const credentialId = randomUUID();

    const rmq = createMockRmqContext();
    await controller.handleCreateOAuthUser(
      {
        userId,
        credentialId,
        email: 'alice@example.com',
        name: 'Alice',
        provider: 'google',
      },
      rmq.ctx,
    );

    const token = await signerJwt.signAsync({
      sub: userId,
      email: 'alice@example.com',
      sid: randomUUID(),
    });

    await request(app.getHttpServer()).get('/users/me').expect(401);

    const meBefore = await request(app.getHttpServer())
      .get('/users/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(meBefore.body.profileCompleted).toBe(false);
    expect(meBefore.body.name).toBe('Alice');

    // Empty name rejected by ValidationPipe
    await request(app.getHttpServer())
      .patch('/users/me/complete-profile')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: '' })
      .expect(400);

    const completed = await request(app.getHttpServer())
      .patch('/users/me/complete-profile')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Alice Silva', phone: '+1-555-0100' })
      .expect(200);

    expect(completed.body.profileCompleted).toBe(true);
    expect(completed.body.name).toBe('Alice Silva');
    expect(completed.body.phone).toBe('+1-555-0100');
    expect(completed.body.profileCompletedAt).toBeTruthy();

    const meAfter = await request(app.getHttpServer())
      .get('/users/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(meAfter.body.profileCompleted).toBe(true);
    expect(meAfter.body.phone).toBe('+1-555-0100');
  });
});
