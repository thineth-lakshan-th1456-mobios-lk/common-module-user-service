import { HttpStatus, INestApplication, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { generateKeyPairSync, randomUUID } from 'crypto';
import * as request from 'supertest';
import { IntrospectionService } from '../src/common/auth/introspection.service';
import { JwksService } from '../src/common/auth/jwks.service';
import { RevocationService } from '../src/common/auth/revocation.service';
import { ApiErrorException } from '../src/common/errors/api-error.exception';
import { ApiExceptionFilter } from '../src/common/filters/api-exception.filter';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { ResponseEnvelopeInterceptor } from '../src/common/interceptors/response-envelope.interceptor';
import { UsersMeProfileController } from '../src/controllers/users-me-profile.controller';
import { DatabaseService } from '../src/database/database.service';
import { OutboxEntity, UserEntity } from '../src/database/entities';
import { UsersService } from '../src/services/users.service';
import { MinioStorageAdapter } from '../src/storage/minio-storage.adapter';
import {
  OBJECT_STORAGE,
  ObjectStoragePort,
} from '../src/storage/object-storage.interface';

const JWT_ALGORITHM = 'RS256';
const JWT_ISSUER = 'auth-service';
const JWT_AUDIENCE = 'rabbitmq-app';

describe('REQ-20 DELETE /v1/users/me/profile-picture', () => {
  let app: INestApplication;
  let usersService: UsersService;
  let signerJwt: JwtService;
  let usersStore: Map<string, UserEntity>;
  let storageMock: jest.Mocked<ObjectStoragePort>;
  let dbQueryMock: jest.Mock;
  let introspectionMock: jest.Mock;

  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const makeUser = (overrides: Partial<UserEntity> = {}): UserEntity => {
    const now = new Date('2026-12-15T08:00:00.000Z');
    const id = overrides.id ?? randomUUID();
    const key = `user-profile-pictures/${id}/avatar.jpg`;
    return {
      id,
      name: 'Jane Doe',
      email: `jane-${id.slice(0, 8)}@example.test`,
      credentialId: randomUUID(),
      phone: null,
      gender: 'FEMALE',
      dob: '1998-05-10',
      mobileNumber: '+94771234567',
      profileCompleted: true,
      profileCompletedAt: now,
      profilePictureUrl: `http://localhost:9000/user-service/${key}`,
      profilePictureKey: key,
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
    usersStore = new Map();
    introspectionMock = jest.fn().mockResolvedValue({
      active: true,
      permissions: [],
    });
    storageMock = {
      uploadObject: jest.fn(),
      getObject: jest.fn(),
      deleteObject: jest.fn().mockResolvedValue(undefined),
      getPublicUrl: jest.fn(),
    };
    dbQueryMock = jest.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('SET profile_picture_url = NULL')) {
        const targetId = params[0] as string;
        const existing = usersStore.get(targetId);
        if (existing) {
          existing.profilePictureUrl = null;
          existing.profilePictureKey = null;
          existing.profilePictureUpdatedAt = null;
          existing.version += 1;
          existing.updatedAt = new Date();
        }
      }
      return { rows: [] };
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

    const mod = await Test.createTestingModule({
      imports: [JwtModule.register({})],
      controllers: [UsersMeProfileController],
      providers: [
        UsersService,
        JwtAuthGuard,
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
          useValue: { isRevoked: jest.fn().mockResolvedValue(false) },
        },
        { provide: OBJECT_STORAGE, useValue: storageMock },
        {
          provide: DatabaseService,
          useValue: {
            query: dbQueryMock,
            withTransaction: jest.fn(async (fn: (c: { query: jest.Mock }) => Promise<unknown>) =>
              fn({ query: dbQueryMock }),
            ),
          },
        },
        {
          provide: getRepositoryToken(UserEntity),
          useValue: {
            findOne: jest.fn(async ({ where }: { where: { id?: string } }) =>
              where.id ? (usersStore.get(where.id) ?? null) : null,
            ),
          },
        },
        { provide: getRepositoryToken(OutboxEntity), useValue: {} },
        { provide: getDataSourceToken(), useValue: {} },
        {
          provide: 'AUTH_SERVICE',
          useValue: { connect: jest.fn(), close: jest.fn() },
        },
      ],
    }).compile();

    usersService = mod.get(UsersService);
    app = mod.createNestApplication();
    app.useGlobalFilters(new ApiExceptionFilter());
    app.useGlobalInterceptors(
      new ResponseEnvelopeInterceptor(app.get(Reflector)),
    );
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  describe('MinioStorageAdapter.deleteObject idempotency', () => {
    const baseConfig = {
      endpoint: 'http://localhost:9000',
      publicUrl: 'http://localhost:9000',
      bucket: 'user-profile-pictures',
      accessKey: 'app-key',
      secretKey: 'super-secret-value',
      region: 'us-east-1',
      useSsl: false,
    };

    it('treats NoSuchKey / 404 as idempotent success and maps real errors to 503', async () => {
      const notFoundErr = Object.assign(new Error('NoSuchKey'), {
        name: 'NoSuchKey',
        $metadata: { httpStatusCode: 404 },
      });
      const send = jest
        .fn()
        .mockRejectedValueOnce(notFoundErr)
        .mockRejectedValueOnce(new Error('ECONNREFUSED super-secret-value'));
      const adapter = new MinioStorageAdapter({ send } as never, baseConfig);

      await expect(
        adapter.deleteObject('users/u1/missing.jpg'),
      ).resolves.toBeUndefined();

      await expect(
        adapter.deleteObject('users/u1/down.jpg'),
      ).rejects.toMatchObject({ status: HttpStatus.SERVICE_UNAVAILABLE });
    });
  });

  describe('Unit tests: UsersService.deleteMyProfilePicture', () => {
    it('deletes existing MinIO object by DB key, clears all 3 DB fields, and preserves unrelated user fields', async () => {
      const user = makeUser();
      const expectedKey = user.profilePictureKey!;
      usersStore.set(user.id, user);

      const res = await usersService.deleteMyProfilePicture(user.id, 'c-del-1');
      expect(res).toBeNull();
      expect(storageMock.deleteObject).toHaveBeenCalledTimes(1);
      expect(storageMock.deleteObject).toHaveBeenCalledWith(expectedKey);
      expect(user.profilePictureUrl).toBeNull();
      expect(user.profilePictureKey).toBeNull();
      expect(user.profilePictureUpdatedAt).toBeNull();
      expect(user.name).toBe('Jane Doe');
      expect(user.email).toContain('jane-');
      expect(user.mobileNumber).toBe('+94771234567');
    });

    it('returns null without calling storage when profile_picture_key is null', async () => {
      const user = makeUser({
        profilePictureUrl: null,
        profilePictureKey: null,
        profilePictureUpdatedAt: null,
      });
      usersStore.set(user.id, user);

      const res = await usersService.deleteMyProfilePicture(user.id, 'c-noop');
      expect(res).toBeNull();
      expect(storageMock.deleteObject).not.toHaveBeenCalled();
      expect(dbQueryMock).not.toHaveBeenCalled();
    });

    it('throws 404 when user does not exist', async () => {
      await expect(
        usersService.deleteMyProfilePicture(randomUUID(), 'c-404'),
      ).rejects.toMatchObject({ status: 404 });
      expect(storageMock.deleteObject).not.toHaveBeenCalled();
    });

    it('preserves DB metadata, logs context, and throws 503 when storage deletion fails', async () => {
      const user = makeUser();
      const origUrl = user.profilePictureUrl;
      const origKey = user.profilePictureKey;
      const origUpdatedAt = user.profilePictureUpdatedAt;
      usersStore.set(user.id, user);

      const logSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      storageMock.deleteObject.mockRejectedValueOnce(
        new ApiErrorException(
          HttpStatus.SERVICE_UNAVAILABLE,
          'STORAGE_UNAVAILABLE',
          'Failed to delete object from storage',
        ),
      );

      await expect(
        usersService.deleteMyProfilePicture(user.id, 'c-s3-fail'),
      ).rejects.toMatchObject({ status: 503 });

      expect(dbQueryMock).not.toHaveBeenCalled();
      expect(user.profilePictureUrl).toBe(origUrl);
      expect(user.profilePictureKey).toBe(origKey);
      expect(user.profilePictureUpdatedAt).toBe(origUpdatedAt);

      const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      logSpy.mockRestore();
      expect(logged).toContain('c-s3-fail');
      expect(logged).toContain(user.id);
    });

    it('logs and throws controlled 500 without raw DB error when PostgreSQL update fails after storage deletion', async () => {
      const user = makeUser();
      usersStore.set(user.id, user);
      dbQueryMock.mockRejectedValueOnce(
        new Error('PG relation syntax secret_internal_detail'),
      );

      try {
        await usersService.deleteMyProfilePicture(user.id, 'c-db-fail');
        fail('Expected 500');
      } catch (err) {
        expect(err).toBeInstanceOf(ApiErrorException);
        expect((err as ApiErrorException).getStatus()).toBe(500);
        expect((err as ApiErrorException).message).not.toContain(
          'secret_internal_detail',
        );
      }
      expect(storageMock.deleteObject).toHaveBeenCalledTimes(1);
    });
  });

  describe('Controller / E2E tests: DELETE /v1/users/me/profile-picture', () => {
    it('deletes profile picture idempotently (including repeated calls and users without picture) without body', async () => {
      const user = makeUser();
      const otherUser = makeUser();
      usersStore.set(user.id, user);
      usersStore.set(otherUser.id, otherUser);
      const token = await signToken({ sub: user.id });

      const first = await request(app.getHttpServer())
        .delete('/v1/users/me/profile-picture')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-del-1')
        .expect(200);

      expect(first.headers['x-correlation-id']).toBe('corr-del-1');
      expect(first.body).toEqual({
        status: 'success',
        message: 'Profile picture deleted successfully',
        data: null,
      });
      expect(storageMock.deleteObject).toHaveBeenCalledTimes(1);
      // Other user's profile picture remains untouched
      expect(otherUser.profilePictureKey).not.toBeNull();

      // Repeated call is idempotent (no additional MinIO call)
      const second = await request(app.getHttpServer())
        .delete('/v1/users/me/profile-picture')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(second.body.data).toBeNull();
      expect(storageMock.deleteObject).toHaveBeenCalledTimes(1);
    });

    it('rejects missing, invalid, expired, and revoked tokens with 401', async () => {
      await request(app.getHttpServer())
        .delete('/v1/users/me/profile-picture')
        .expect(401);

      await request(app.getHttpServer())
        .delete('/v1/users/me/profile-picture')
        .set('Authorization', 'Bearer bad-jwt')
        .expect(401);

      const expired = await signToken({ sub: randomUUID() }, '-1s');
      await request(app.getHttpServer())
        .delete('/v1/users/me/profile-picture')
        .set('Authorization', `Bearer ${expired}`)
        .expect(401);

      introspectionMock.mockResolvedValueOnce({ active: false });
      const revoked = await signToken({ sub: randomUUID() });
      await request(app.getHttpServer())
        .delete('/v1/users/me/profile-picture')
        .set('Authorization', `Bearer ${revoked}`)
        .expect(401);
    });

    it('returns 404 when authenticated user does not exist', async () => {
      const token = await signToken({ sub: randomUUID() });
      const res = await request(app.getHttpServer())
        .delete('/v1/users/me/profile-picture')
        .set('Authorization', `Bearer ${token}`)
        .expect(404);
      expect(res.body.error.code).toBe('USER_NOT_FOUND');
    });

    it('returns controlled 503 when storage deletion fails without exposing internal details', async () => {
      const user = makeUser();
      usersStore.set(user.id, user);
      const token = await signToken({ sub: user.id });

      storageMock.deleteObject.mockRejectedValueOnce(
        new ApiErrorException(
          HttpStatus.SERVICE_UNAVAILABLE,
          'STORAGE_UNAVAILABLE',
          'Failed to delete object from storage',
        ),
      );

      const res = await request(app.getHttpServer())
        .delete('/v1/users/me/profile-picture')
        .set('Authorization', `Bearer ${token}`)
        .expect(503);
      expect(res.body.error.code).toBe('STORAGE_UNAVAILABLE');
      expect(JSON.stringify(res.body)).not.toContain('minio');
      expect(JSON.stringify(res.body)).not.toContain(user.profilePictureKey!);
    });
  });
});
