import { INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { generateKeyPairSync, randomUUID } from 'crypto';
import * as request from 'supertest';
import { IntrospectionService } from '../src/common/auth/introspection.service';
import { JwksService } from '../src/common/auth/jwks.service';
import { RevocationService } from '../src/common/auth/revocation.service';
import { ApiExceptionFilter } from '../src/common/filters/api-exception.filter';
import { AdminOrInternalGuard } from '../src/common/guards/admin-or-internal.guard';
import { InternalServiceGuard } from '../src/common/guards/internal-service.guard';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../src/common/guards/permissions.guard';
import { ResponseEnvelopeInterceptor } from '../src/common/interceptors/response-envelope.interceptor';
import { AccountVerificationConfig } from '../src/config/account-verification.config';
import { UsersLifecycleController } from '../src/controllers/users-lifecycle.controller';
import { UsersProfileController } from '../src/controllers/users-profile.controller';
import { UsersSearchController } from '../src/controllers/users-search.controller';
import { DatabaseService } from '../src/database/database.service';
import { OutboxEntity } from '../src/database/entities/outbox.entity';
import { UserEntity } from '../src/database/entities/user.entity';
import { OutboxService } from '../src/messaging/outbox/outbox.service';
import { AccountVerificationService } from '../src/services/account-verification.service';
import { UsersLifecycleService } from '../src/services/users-lifecycle.service';
import { UsersService } from '../src/services/users.service';
import { OBJECT_STORAGE } from '../src/storage/object-storage.interface';

describe('Audit Remediation: Missing E2E Coverage', () => {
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
  let usersById: Map<string, UserEntity>;
  let lifecycleMock: {
    initiateDeactivation: jest.Mock;
    initiateReactivation: jest.Mock;
    initiateDeletion: jest.Mock;
  };

  function signToken(
    sub: string,
    permissions: string[] = [],
    overrides: Record<string, unknown> = {},
  ) {
    return jwtService.sign(
      {
        sub,
        email: 'actor@example.test',
        jti: randomUUID(),
        token_use: 'access',
        permissions,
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

  beforeEach(async () => {
    process.env.JWT_ISSUER = 'auth-service';
    process.env.JWT_AUDIENCE = 'common-module';
    usersById = new Map();

    const oauthUserId = '11111111-1111-4111-8111-111111111111';
    const oauthUser = new UserEntity();
    oauthUser.id = oauthUserId;
    oauthUser.name = 'Incomplete OAuth';
    oauthUser.email = 'oauth@example.test';
    oauthUser.credentialId = randomUUID();
    oauthUser.gender = null;
    oauthUser.dob = null;
    oauthUser.mobileNumber = null;
    oauthUser.profileCompleted = false;
    oauthUser.profileCompletedAt = null;
    oauthUser.emailVerified = true;
    oauthUser.status = 'ACTIVE';
    oauthUser.deletedAt = null;
    oauthUser.createdAt = new Date('2026-12-01T00:00:00Z');
    oauthUser.updatedAt = new Date('2026-12-01T00:00:00Z');
    usersById.set(oauthUserId, oauthUser);

    lifecycleMock = {
      initiateDeactivation: jest.fn(),
      initiateReactivation: jest.fn(async ({ userId }) => ({
        sagaId: randomUUID(),
        userId,
        sagaType: 'REACTIVATE',
        state: 'PENDING_REACTIVATION',
      })),
      initiateDeletion: jest.fn(async ({ userId }) => ({
        sagaId: randomUUID(),
        userId,
        sagaType: 'SOFT_DELETE',
        state: 'PENDING_DELETION',
      })),
    };

    const userRepoMock = {
      findOne: jest.fn(async (opts: { where?: { id?: unknown; mobileNumber?: unknown; email?: unknown } }) => {
        if (typeof opts?.where?.id === 'string' && !opts.where.mobileNumber && !opts.where.email) {
          return usersById.get(opts.where.id) ?? null;
        }
        return null;
      }),
      save: jest.fn(async (u: UserEntity) => {
        u.updatedAt = new Date();
        usersById.set(u.id, u);
        return u;
      }),
    };

    const dbMock = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('COUNT(*)')) {
          return { rows: [{ total: '1' }], rowCount: 1 };
        }
        if (sql.includes('FROM users')) {
          const u = usersById.get(oauthUserId)!;
          return {
            rows: [
              {
                id: u.id,
                name: u.name,
                email: u.email,
                status: u.status,
                created_at: u.createdAt,
                updated_at: u.updatedAt,
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }),
    };

    const dataSourceMock = {
      transaction: jest.fn(async (fn: (m: unknown) => Promise<unknown>) => {
        const qb = {
          where: () => qb,
          andWhere: () => qb,
          select: () => qb,
          getOne: async () => null,
        };
        return fn({
          findOne: (
            _entity: unknown,
            opts: Parameters<typeof userRepoMock.findOne>[0],
          ) => userRepoMock.findOne(opts),
          createQueryBuilder: () => qb,
          save: jest.fn(async (_entity: unknown, u: UserEntity) =>
            userRepoMock.save(u),
          ),
        });
      }),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [JwtModule.register({})],
      controllers: [
        UsersSearchController,
        UsersProfileController,
        UsersLifecycleController,
      ],
      providers: [
        UsersService,
        JwtAuthGuard,
        PermissionsGuard,
        InternalServiceGuard,
        AdminOrInternalGuard,
        { provide: UsersLifecycleService, useValue: lifecycleMock },
        { provide: DatabaseService, useValue: dbMock },
        { provide: getDataSourceToken(), useValue: dataSourceMock },
        { provide: getRepositoryToken(UserEntity), useValue: userRepoMock },
        { provide: getRepositoryToken(OutboxEntity), useValue: {} },
        {
          provide: 'AUTH_SERVICE',
          useValue: {
            send: jest.fn(),
            connect: jest.fn(),
            close: jest.fn(),
          },
        },
        {
          provide: OutboxService,
          useValue: { enqueue: jest.fn(), triggerImmediateFlush: jest.fn() },
        },
        { provide: AccountVerificationConfig, useValue: {} },
        { provide: AccountVerificationService, useValue: {} },
        { provide: OBJECT_STORAGE, useValue: {} },
        {
          provide: JwksService,
          useValue: { getPublicKey: jest.fn(async () => publicKeyPem) },
        },
        {
          provide: RevocationService,
          useValue: { isTokenRevoked: jest.fn(async () => false) },
        },
        {
          provide: IntrospectionService,
          useValue: { introspect: jest.fn(async () => ({ active: true })) },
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
    if (app) {
      await app.close();
    }
  });

  it('POST /v1/users/search succeeds with user.read permission and rejects callers without it', async () => {
    const adminToken = signToken(randomUUID(), ['user.read']);
    const userToken = signToken(randomUUID(), []);

    await request(app.getHttpServer())
      .post('/v1/users/search')
      .set('Authorization', `Bearer ${userToken}`)
      .send({})
      .expect(403);

    const res = await request(app.getHttpServer())
      .post('/v1/users/search?_page=1&_count=10')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({})
      .expect(200);

    expect(res.body.status).toBe('success');
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].email).toBe('oauth@example.test');
  });

  it('POST /v1/users/profile/complete completes profile for an incomplete OAuth user', async () => {
    const oauthUserId = '11111111-1111-4111-8111-111111111111';
    const token = signToken(oauthUserId, [], {
      email: 'oauth@example.test',
      provider: 'google',
      email_verified: true,
    });

    const res = await request(app.getHttpServer())
      .post('/v1/users/profile/complete')
      .set('Authorization', `Bearer ${token}`)
      .send({
        gender: 'MALE',
        dob: '2000-01-15',
        email: 'oauth@example.test',
        mobile_number: '+94771234567',
      })
      .expect(200);

    expect(res.body.status).toBe('success');
    expect(res.body.data.data.profile_completed).toBe(true);
    expect(usersById.get(oauthUserId)!.profileCompleted).toBe(true);
    expect(usersById.get(oauthUserId)!.mobileNumber).toBe('+94771234567');
  });

  it('POST /v1/users/:userId/activate initiates reactivation with user.reactivate permission', async () => {
    const targetId = randomUUID();
    const adminToken = signToken(randomUUID(), ['user.reactivate']);

    const res = await request(app.getHttpServer())
      .post(`/v1/users/${targetId}/activate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({})
      .expect(202);

    expect(res.body.status).toBe('success');
    expect(res.body.data.sagaType).toBe('REACTIVATE');
    expect(lifecycleMock.initiateReactivation).toHaveBeenCalledWith(
      expect.objectContaining({ userId: targetId }),
    );
  });

  it('DELETE /v1/users/:userId initiates deletion with user.delete permission', async () => {
    const targetId = randomUUID();
    const adminToken = signToken(randomUUID(), ['user.delete']);

    const res = await request(app.getHttpServer())
      .delete(`/v1/users/${targetId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(202);

    expect(res.body.status).toBe('success');
    expect(res.body.data.sagaType).toBe('SOFT_DELETE');
    expect(lifecycleMock.initiateDeletion).toHaveBeenCalledWith(
      expect.objectContaining({ userId: targetId }),
    );
  });
});
