import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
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
import { UsersProfileController } from '../src/controllers/users-profile.controller';
import { DatabaseService } from '../src/database/database.service';
import { OutboxEntity, UserEntity } from '../src/database/entities';
import { UsersService } from '../src/services/users.service';
import { OBJECT_STORAGE } from '../src/storage/object-storage.interface';

const JWT_ALGORITHM = 'RS256';
const JWT_ISSUER = 'auth-service';
const JWT_AUDIENCE = 'rabbitmq-app';
const SERVICE_TOKEN = 'test-internal-service-secret-token';

describe('REQ-17 GET /v1/users/me and GET /v1/users/:userId', () => {
  const originalEnv = { ...process.env };

  let app: INestApplication;
  let usersService: UsersService;
  let signerJwt: JwtService;
  let usersStore: Map<string, UserEntity>;
  let revokedJtis: Set<string>;
  let introspectionMock: jest.Mock;

  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const makeUser = (overrides: Partial<UserEntity> = {}): UserEntity => {
    const now = new Date('2026-12-01T10:00:00.000Z');
    const id = overrides.id ?? randomUUID();
    return {
      id,
      name: 'Jane Doe',
      email: `jane-${id.slice(0, 8)}@example.test`,
      credentialId: randomUUID(),
      phone: null,
      gender: 'FEMALE',
      dob: '1995-05-15',
      mobileNumber: '+94771234567',
      profileCompleted: true,
      profileCompletedAt: now,
      profilePictureUrl: 'http://localhost:9000/user-profile-pictures/users/id/avatar.webp',
      profilePictureKey: `users/${id}/avatar.webp`,
      profilePictureUpdatedAt: now,
      registrationChannel: 'email',
      emailVerified: true,
      emailVerifiedAt: now,
      mobileVerified: false,
      mobileVerifiedAt: null,
      accountVerified: true,
      accountVerifiedAt: now,
      emailOtpHash: null,
      emailOtpExpiresAt: null,
      emailOtpAttempts: 0,
      emailOtpResendCount: 0,
      emailOtpLastSentAt: null,
      mobileOtpHash: null,
      mobileOtpExpiresAt: null,
      mobileOtpAttempts: 0,
      mobileOtpResendCount: 0,
      mobileOtpLastSentAt: null,
      status: 'ACTIVE',
      version: 1,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    };
  };

  const signToken = (claims: Record<string, unknown>, expiresIn = '15m') =>
    signerJwt.signAsync(
      {
        sub: randomUUID(),
        jti: randomUUID(),
        sid: randomUUID(),
        permissions: [],
        ...claims,
      },
      { expiresIn },
    );

  beforeEach(async () => {
    process.env = {
      ...originalEnv,
      INTROSPECTION_SERVICE_TOKEN: SERVICE_TOKEN,
    };
    usersStore = new Map();
    revokedJtis = new Set();
    introspectionMock = jest.fn().mockResolvedValue({
      active: true,
      permissions: [],
    });

    signerJwt = new JwtService({
      privateKey,
      signOptions: {
        algorithm: JWT_ALGORITHM,
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
        keyid: 'test-kid',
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
          useValue: { introspect: introspectionMock },
        },
        {
          provide: RevocationService,
          useValue: {
            isRevoked: jest.fn(async (jti?: string) =>
              Boolean(jti && revokedJtis.has(jti)),
            ),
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
              where.id ? (usersStore.get(where.id) ?? null) : null,
            ),
          },
        },
        {
          provide: getRepositoryToken(OutboxEntity),
          useValue: { insert: jest.fn() },
        },
        {
          provide: getDataSourceToken(),
          useValue: { transaction: jest.fn() },
        },
        {
          provide: 'AUTH_SERVICE',
          useValue: {
            connect: jest.fn().mockResolvedValue(undefined),
            close: jest.fn(),
          },
        },
      ],
    }).compile();

    usersService = moduleRef.get(UsersService);
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(new ApiExceptionFilter());
    app.useGlobalInterceptors(
      new ResponseEnvelopeInterceptor(app.get(Reflector)),
    );
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe('GET /v1/users/me', () => {
    it('returns authenticated user profile with profilePictureName and omits internal profilePictureKey / profilePictureUrl', async () => {
      const user = makeUser();
      usersStore.set(user.id, user);
      const token = await signToken({ sub: user.id, permissions: [] });

      const res = await request(app.getHttpServer())
        .get('/v1/users/me')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-me-1')
        .expect(200);

      expect(res.headers['x-correlation-id']).toBe('corr-me-1');
      expect(res.body.status).toBe('success');
      expect(res.body.data.id).toBe(user.id);
      expect(res.body.data.profilePictureKey).toBeUndefined();
      expect(res.body.data.profilePictureName).toBe('avatar.webp');
      expect(res.body.data.profilePictureUrl).toBeUndefined();
      expect(res.body.data.passwordHash).toBeUndefined();
    });

    it('returns null for profilePictureName (and omits profilePictureKey) when no profile picture exists', async () => {
      const user = makeUser({
        profilePictureKey: null,
        profilePictureUrl: null,
        profilePictureUpdatedAt: null,
      });
      usersStore.set(user.id, user);
      const token = await signToken({ sub: user.id });

      const res = await request(app.getHttpServer())
        .get('/v1/users/me')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);

      expect(res.body.data.profilePictureKey).toBeUndefined();
      expect(res.body.data.profilePictureName).toBeNull();
    });

    it('rejects missing, expired, invalid, and revoked tokens with 401', async () => {
      await request(app.getHttpServer()).get('/v1/users/me').expect(401);

      await request(app.getHttpServer())
        .get('/v1/users/me')
        .set('Authorization', 'Bearer not-a-jwt')
        .expect(401);

      const expired = await signToken({ sub: randomUUID() }, '-1s');
      await request(app.getHttpServer())
        .get('/v1/users/me')
        .set('Authorization', `Bearer ${expired}`)
        .expect(401);

      const revokedJti = randomUUID();
      revokedJtis.add(revokedJti);
      introspectionMock.mockResolvedValueOnce({ active: false });
      const revokedToken = await signToken({ sub: randomUUID(), jti: revokedJti });
      const revokedRes = await request(app.getHttpServer())
        .get('/v1/users/me')
        .set('Authorization', `Bearer ${revokedToken}`)
        .expect(401);
      expect(revokedRes.body.error.code).toBe('AUTH_TOKEN_REVOKED');
    });

    it('returns 404 USER_NOT_FOUND for nonexistent or soft-deleted user', async () => {
      const missingToken = await signToken({ sub: randomUUID() });
      const missingRes = await request(app.getHttpServer())
        .get('/v1/users/me')
        .set('Authorization', `Bearer ${missingToken}`)
        .expect(404);
      expect(missingRes.body.error.code).toBe('USER_NOT_FOUND');

      const deletedUser = makeUser({ status: 'DELETED', deletedAt: new Date() });
      usersStore.set(deletedUser.id, deletedUser);
      const deletedToken = await signToken({ sub: deletedUser.id });
      const deletedRes = await request(app.getHttpServer())
        .get('/v1/users/me')
        .set('Authorization', `Bearer ${deletedToken}`)
        .expect(404);
      expect(deletedRes.body.error.code).toBe('USER_NOT_FOUND');
    });
  });

  describe('GET /v1/users/:userId', () => {
    it('allows admin JWT with user.read permission to fetch user profile', async () => {
      const target = makeUser();
      usersStore.set(target.id, target);
      introspectionMock.mockResolvedValueOnce({
        active: true,
        permissions: ['user.read'],
      });
      const adminToken = await signToken({
        sub: randomUUID(),
        permissions: ['user.read'],
      });

      const res = await request(app.getHttpServer())
        .get(`/v1/users/${target.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);

      expect(res.body.data.id).toBe(target.id);
      expect(res.body.data.profilePictureName).toBe('avatar.webp');
    });

    it('allows valid internal x-service-token without being rejected by PermissionsGuard', async () => {
      const target = makeUser({
        profilePictureKey: `users/${randomUUID()}/photo.png`,
      });
      usersStore.set(target.id, target);

      const res = await request(app.getHttpServer())
        .get(`/v1/users/${target.id}`)
        .set('x-service-token', SERVICE_TOKEN)
        .expect(200);

      expect(res.body.data.id).toBe(target.id);
      expect(res.body.data.profilePictureName).toBe('photo.png');
    });

    it('returns soft-deleted user profile with status DELETED for admin and internal callers', async () => {
      const deleted = makeUser({ status: 'DELETED', deletedAt: new Date() });
      usersStore.set(deleted.id, deleted);

      const internalRes = await request(app.getHttpServer())
        .get(`/v1/users/${deleted.id}`)
        .set('x-service-token', SERVICE_TOKEN)
        .expect(200);
      expect(internalRes.body.data.status).toBe('DELETED');

      introspectionMock.mockResolvedValueOnce({
        active: true,
        permissions: ['user.read'],
      });
      const adminToken = await signToken({
        sub: randomUUID(),
        permissions: ['user.read'],
      });
      const adminRes = await request(app.getHttpServer())
        .get(`/v1/users/${deleted.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      expect(adminRes.body.data.status).toBe('DELETED');
    });

    it('rejects invalid x-service-token (including mismatched length) with 401 and does not fall back to JWT', async () => {
      const target = makeUser();
      usersStore.set(target.id, target);
      const adminToken = await signToken({
        sub: randomUUID(),
        permissions: ['user.read'],
      });

      await request(app.getHttpServer())
        .get(`/v1/users/${target.id}`)
        .set('x-service-token', 'short')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(401);
    });

    it('returns 503 when x-service-token is used and INTROSPECTION_SERVICE_TOKEN is unconfigured', async () => {
      delete process.env.INTROSPECTION_SERVICE_TOKEN;
      await request(app.getHttpServer())
        .get(`/v1/users/${randomUUID()}`)
        .set('x-service-token', SERVICE_TOKEN)
        .expect(503);
    });

    it('rejects end-user JWT lacking user.read permission with 403 AUTH_FORBIDDEN', async () => {
      const target = makeUser();
      usersStore.set(target.id, target);
      const token = await signToken({ sub: randomUUID(), permissions: [] });

      const res = await request(app.getHttpServer())
        .get(`/v1/users/${target.id}`)
        .set('Authorization', `Bearer ${token}`)
        .expect(403);
      expect(res.body.error.code).toBe('AUTH_FORBIDDEN');
    });

    it('returns 400 for malformed UUID and 404 for nonexistent/hard-deleted user', async () => {
      await request(app.getHttpServer())
        .get('/v1/users/not-a-uuid')
        .set('x-service-token', SERVICE_TOKEN)
        .expect(400);

      const res = await request(app.getHttpServer())
        .get(`/v1/users/${randomUUID()}`)
        .set('x-service-token', SERVICE_TOKEN)
        .expect(404);
      expect(res.body.error.code).toBe('USER_NOT_FOUND');
    });
  });

  it('preserves backward compatibility of UsersService.getProfile()', async () => {
    const user = makeUser();
    usersStore.set(user.id, user);

    const legacyProfile = await usersService.getProfile(user.id);
    expect(legacyProfile).toEqual({
      id: user.id,
      name: user.name,
      email: user.email,
      credentialId: user.credentialId,
      mobileNumber: user.mobileNumber,
      profileCompleted: true,
      profileCompletedAt: user.profileCompletedAt!.toISOString(),
      createdAt: user.createdAt.toISOString(),
    });
  });
});
