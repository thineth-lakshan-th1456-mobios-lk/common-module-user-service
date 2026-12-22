import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { generateKeyPairSync, randomUUID } from 'crypto';
import * as request from 'supertest';
import { IntrospectionService } from '../common/auth/introspection.service';
import { JwksService } from '../common/auth/jwks.service';
import { RevocationService } from '../common/auth/revocation.service';
import { AdminOrInternalGuard } from '../common/guards/admin-or-internal.guard';
import { InternalServiceGuard } from '../common/guards/internal-service.guard';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../common/guards/permissions.guard';
import { UsersProfileController } from '../controllers/users-profile.controller';
import { DatabaseService } from '../database/database.service';
import {
  OutboxEntity,
  ProcessedMessageEntity,
  UserEntity,
} from '../database/entities';
import { OBJECT_STORAGE } from '../storage/object-storage.interface';
import { UsersService } from './users.service';

const JWT_ALGORITHM = 'RS256';
const JWT_DEFAULT_ISSUER = 'auth-service';
const JWT_DEFAULT_AUDIENCE = 'rabbitmq-app';

describe('UsersService OAuth & Profile Completion', () => {
  let app: INestApplication;
  let usersService: UsersService;
  let signerJwt: JwtService;

  const users = new Map<string, UserEntity>();
  const processedMessages = new Map<string, ProcessedMessageEntity>();

  const makeManager = () => ({
    findOne: jest.fn(
      async (entity: unknown, opts: { where?: Record<string, unknown> }) => {
        if (entity === ProcessedMessageEntity) {
          return (
            processedMessages.get(String(opts?.where?.idempotencyKey ?? '')) ??
            null
          );
        }
        if (entity === UserEntity) {
          const where = opts?.where ?? {};
          for (const u of users.values()) {
            if (where.id && u.id === where.id) return u;
            if (where.email && u.email === where.email) return u;
          }
          return null;
        }
        return null;
      },
    ),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
      createdAt: new Date(),
      updatedAt: new Date(),
      profileCompleted: false,
      profileCompletedAt: null,
      phone: null,
      status: 'ACTIVE',
      version: 1,
      deletedAt: null,
      ...data,
    })),
    save: jest.fn(
      async (
        entity: unknown,
        row: Record<string, unknown> & { id?: string; idempotencyKey?: string },
      ) => {
        if (entity === UserEntity) {
          users.set(row.id!, row as unknown as UserEntity);
          return row;
        }
        if (entity === ProcessedMessageEntity) {
          processedMessages.set(
            row.idempotencyKey!,
            row as unknown as ProcessedMessageEntity,
          );
          return row;
        }
        return row;
      },
    ),
    delete: jest.fn(
      async (
        entity: unknown,
        criteria: { id?: string; credentialId?: string },
      ) => {
        if (entity !== UserEntity) return { affected: 0 };
        let affected = 0;
        for (const [id, u] of users.entries()) {
          if (
            (criteria.id && u.id === criteria.id) ||
            (criteria.credentialId && u.credentialId === criteria.credentialId)
          ) {
            users.delete(id);
            affected += 1;
          }
        }
        return { affected };
      },
    ),
  });

  beforeAll(async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    signerJwt = new JwtService({
      privateKey,
      signOptions: {
        algorithm: JWT_ALGORITHM,
        expiresIn: '15m',
        issuer: JWT_DEFAULT_ISSUER,
        audience: JWT_DEFAULT_AUDIENCE,
        header: { alg: JWT_ALGORITHM, typ: 'JWT', kid: 'test-kid' },
      },
    });

    const moduleRef = await Test.createTestingModule({
      imports: [JwtModule.register({})],
      controllers: [UsersProfileController],
      providers: [
        UsersService,
        InternalServiceGuard,
        JwtAuthGuard,
        PermissionsGuard,
        AdminOrInternalGuard,
        {
          provide: JwksService,
          useValue: { getPublicKey: jest.fn().mockResolvedValue(publicKey) },
        },
        {
          provide: IntrospectionService,
          useValue: {
            introspect: jest.fn().mockResolvedValue({
              active: true,
              provider: 'google',
              emailVerified: true,
            }),
          },
        },
        {
          provide: DatabaseService,
          useValue: { query: jest.fn(), withTransaction: jest.fn() },
        },
        {
          provide: OBJECT_STORAGE,
          useValue: {},
        },
        {
          provide: getRepositoryToken(UserEntity),
          useValue: {
            findOne: jest.fn(async ({ where }: { where: { id?: string } }) =>
              where.id ? (users.get(where.id) ?? null) : null,
            ),
          },
        },
        {
          provide: getRepositoryToken(OutboxEntity),
          useValue: { insert: jest.fn() },
        },
        {
          provide: getDataSourceToken(),
          useValue: {
            transaction: jest.fn(
              async (
                fn: (m: ReturnType<typeof makeManager>) => Promise<unknown>,
              ) => fn(makeManager()),
            ),
          },
        },
        {
          provide: 'AUTH_SERVICE',
          useValue: {
            connect: jest.fn().mockResolvedValue(undefined),
            close: jest.fn(),
          },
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
    usersService = moduleRef.get(UsersService);
  });

  beforeEach(() => {
    users.clear();
    processedMessages.clear();
  });

  afterAll(async () => {
    await app.close();
  });

  it('provisions and compensates OAuth users idempotently', async () => {
    const userId = randomUUID();
    const credentialId = randomUUID();

    const created = await usersService.createOAuthUser({
      userId,
      credentialId,
      email: 'oauth@example.com',
      name: 'OAuth Alice',
      provider: 'facebook',
      idempotencyKey: `oauth-create:${userId}`,
    });
    expect(created.success).toBe(true);
    expect(created.user?.profileCompleted).toBe(false);
    expect(users.size).toBe(1);

    const replay = await usersService.createOAuthUser({
      userId,
      credentialId,
      email: 'oauth@example.com',
      name: 'OAuth Alice',
      provider: 'facebook',
      idempotencyKey: `oauth-create:${userId}`,
    });
    expect(replay.idempotentReplay).toBe(true);
    expect(users.size).toBe(1);

    const deleted = await usersService.deleteOAuthUser({
      userId,
      credentialId,
      idempotencyKey: `delete-oauth:${userId}`,
    });
    expect(deleted.success).toBe(true);
    expect(deleted.deletedCount).toBe(1);
    expect(users.size).toBe(0);
  });

  it('requires valid JWT on POST /v1/users/profile/complete', async () => {
    await request(app.getHttpServer())
      .post('/v1/users/profile/complete')
      .send({
        gender: 'female',
        dob: '1998-05-10',
        email: 'alice@example.com',
        mobile_number: '+15550100',
      })
      .expect(401);

    const userId = randomUUID();
    const token = await signerJwt.signAsync({
      sub: userId,
      jti: randomUUID(),
      email: 'alice@example.com',
      sid: randomUUID(),
      provider: 'google',
      emailVerified: true,
      tokenUse: 'access',
    });

    // User doesn't exist in mock DB -> passes JwtAuthGuard + ValidationPipe and returns 404
    await request(app.getHttpServer())
      .post('/v1/users/profile/complete')
      .set('Authorization', `Bearer ${token}`)
      .send({
        gender: 'female',
        dob: '1998-05-10',
        email: 'alice@example.com',
        mobile_number: '+15550100',
      })
      .expect(404);
  });
});
