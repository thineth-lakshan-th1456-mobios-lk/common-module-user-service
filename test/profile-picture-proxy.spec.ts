import { HttpStatus, INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { Readable } from 'stream';
import * as request from 'supertest';
import { ApiErrorException } from '../src/common/errors/api-error.exception';
import {
  AuthenticatedRequest,
  JwtAuthGuard,
} from '../src/common/guards/jwt-auth.guard';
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
import { validateProfilePictureFilename } from '../src/utils/image-validation.util';

describe('REQ-18 Profile Picture Proxy Retrieval', () => {
  const userId = '11111111-1111-4111-8111-111111111111';
  const storedKey = `users/${userId}/avatar-123.webp`;
  const fakeImageBytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x01, 0x02]);

  describe('validateProfilePictureFilename', () => {
    it('accepts valid jpg, jpeg, png, and webp filenames', () => {
      expect(validateProfilePictureFilename('avatar-123.webp')).toBe(
        'avatar-123.webp',
      );
      expect(validateProfilePictureFilename('photo.jpg')).toBe('photo.jpg');
      expect(validateProfilePictureFilename('img_1.jpeg')).toBe('img_1.jpeg');
      expect(validateProfilePictureFilename('PIC.PNG')).toBe('PIC.PNG');
    });

    it.each([
      '',
      '   ',
      '../secret.png',
      'sub/avatar.png',
      'sub\\avatar.png',
      'foo..bar.png',
      '%2e%2e%2fsecret.png',
      'a%2fb.png',
      'a%5cb.png',
      'avatar\0.png',
      'avatar.svg',
      'avatar.exe',
      'avatar.php',
      '.hidden.png',
      `${'a'.repeat(125)}.png`,
    ])('rejects invalid filename: %j', (badName) => {
      expect(() => validateProfilePictureFilename(badName)).toThrow(
        ApiErrorException,
      );
    });
  });

  describe('MinioStorageAdapter.getObject', () => {
    const baseConfig = {
      endpoint: 'http://localhost:9000',
      publicUrl: 'http://localhost:9000',
      bucket: 'user-profile-pictures',
      accessKey: 'app-key',
      secretKey: 'super-secret-value',
      region: 'us-east-1',
      useSsl: false,
    };

    it('returns readable body stream and metadata with unquoted ETag', async () => {
      const send = jest.fn().mockResolvedValueOnce({
        Body: Readable.from(fakeImageBytes),
        ContentType: 'image/webp',
        ContentLength: fakeImageBytes.length,
        ETag: '"abc123etag"',
      });
      const adapter = new MinioStorageAdapter({ send } as never, baseConfig);

      const res = await adapter.getObject(storedKey);
      expect(res.key).toBe(storedKey);
      expect(res.contentType).toBe('image/webp');
      expect(res.contentLength).toBe(fakeImageBytes.length);
      expect(res.etag).toBe('abc123etag');
      expect(res.body).toBeInstanceOf(Readable);
    });

    it('maps NoSuchKey / 404 to 404 PROFILE_PICTURE_NOT_FOUND', async () => {
      const notFoundErr = Object.assign(new Error('NoSuchKey'), {
        name: 'NoSuchKey',
        $metadata: { httpStatusCode: 404 },
      });
      const send = jest.fn().mockRejectedValueOnce(notFoundErr);
      const adapter = new MinioStorageAdapter({ send } as never, baseConfig);

      await expect(adapter.getObject(storedKey)).rejects.toMatchObject({
        status: HttpStatus.NOT_FOUND,
      });
    });

    it('maps upstream errors to 503 STORAGE_UNAVAILABLE without leaking secrets', async () => {
      const send = jest
        .fn()
        .mockRejectedValueOnce(new Error('connection failed: super-secret-value'));
      const adapter = new MinioStorageAdapter({ send } as never, baseConfig);

      try {
        await adapter.getObject(storedKey);
        fail('Expected getObject to throw');
      } catch (err) {
        expect(err).toBeInstanceOf(ApiErrorException);
        expect((err as ApiErrorException).getStatus()).toBe(
          HttpStatus.SERVICE_UNAVAILABLE,
        );
        expect((err as ApiErrorException).message).not.toContain(
          'super-secret-value',
        );
      }
    });
  });

  describe('GET /v1/users/me/profile-picture/:filename', () => {
    let app: INestApplication;
    let allowAuth = true;
    let usersStore: Map<string, Partial<UserEntity>>;
    let storageMock: jest.Mocked<ObjectStoragePort>;

    beforeEach(async () => {
      allowAuth = true;
      usersStore = new Map([
        [
          userId,
          {
            id: userId,
            status: 'ACTIVE',
            profilePictureKey: storedKey,
          },
        ],
      ]);
      storageMock = {
        uploadObject: jest.fn(),
        getObject: jest.fn(),
        deleteObject: jest.fn(),
        getPublicUrl: jest.fn(),
      };

      const mod = await Test.createTestingModule({
        controllers: [UsersMeProfileController],
        providers: [
          UsersService,
          { provide: OBJECT_STORAGE, useValue: storageMock },
          { provide: DatabaseService, useValue: {} },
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
      })
        .overrideGuard(JwtAuthGuard)
        .useValue({
          canActivate: (ctx: {
            switchToHttp: () => { getRequest: () => AuthenticatedRequest };
          }) => {
            if (!allowAuth) {
              throw new ApiErrorException(
                HttpStatus.UNAUTHORIZED,
                'AUTH_TOKEN_MISSING',
                'Missing Bearer access token',
              );
            }
            ctx.switchToHttp().getRequest().user = {
              sub: userId,
              jti: 'jti-1',
              permissions: [],
            };
            return true;
          },
        })
        .compile();

      app = mod.createNestApplication();
      app.useGlobalInterceptors(
        new ResponseEnvelopeInterceptor(app.get(Reflector)),
      );
      await app.init();
    });

    afterEach(async () => {
      await app.close();
    });

    it('streams raw image bytes with safe headers (bypassing response envelope)', async () => {
      storageMock.getObject.mockResolvedValueOnce({
        key: storedKey,
        body: Readable.from(fakeImageBytes),
        contentType: 'image/webp',
        contentLength: fakeImageBytes.length,
        etag: 'etag-1',
      });

      const res = await request(app.getHttpServer())
        .get('/v1/users/me/profile-picture/avatar-123.webp')
        .set('X-Correlation-ID', 'corr-pic-1')
        .buffer(true)
        .parse((resStream, cb) => {
          const chunks: Buffer[] = [];
          resStream.on('data', (c) => chunks.push(c));
          resStream.on('end', () => cb(null, Buffer.concat(chunks)));
        })
        .expect(200);

      expect(res.headers['content-type']).toContain('image/webp');
      expect(res.headers['content-length']).toBe(String(fakeImageBytes.length));
      expect(res.headers['etag']).toBe('"etag-1"');
      expect(res.headers['cache-control']).toBe('private, max-age=300');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-correlation-id']).toBe('corr-pic-1');
      expect(Buffer.compare(res.body, fakeImageBytes)).toBe(0);
      expect(storageMock.getObject).toHaveBeenCalledWith(storedKey);
    });

    it('rejects unauthenticated requests with 401', async () => {
      allowAuth = false;
      await request(app.getHttpServer())
        .get('/v1/users/me/profile-picture/avatar-123.webp')
        .expect(401);
      expect(storageMock.getObject).not.toHaveBeenCalled();
    });

    it('rejects invalid / traversal / unsupported filenames with 400', async () => {
      await request(app.getHttpServer())
        .get('/v1/users/me/profile-picture/avatar.svg')
        .expect(400);
      await request(app.getHttpServer())
        .get('/v1/users/me/profile-picture/..%2fsecret.png')
        .expect(400);
      expect(storageMock.getObject).not.toHaveBeenCalled();
    });

    it('returns 404 for unowned filename, missing profile picture, soft-deleted user, or missing object', async () => {
      // Different filename than user's stored profile_picture_key
      await request(app.getHttpServer())
        .get('/v1/users/me/profile-picture/other-user-avatar.webp')
        .expect(404);
      expect(storageMock.getObject).not.toHaveBeenCalled();

      // User has no profile picture
      usersStore.set(userId, {
        id: userId,
        status: 'ACTIVE',
        profilePictureKey: null,
      });
      await request(app.getHttpServer())
        .get('/v1/users/me/profile-picture/avatar-123.webp')
        .expect(404);

      // Soft-deleted user
      usersStore.set(userId, {
        id: userId,
        status: 'DELETED',
        profilePictureKey: storedKey,
      });
      await request(app.getHttpServer())
        .get('/v1/users/me/profile-picture/avatar-123.webp')
        .expect(404);

      // Object missing in storage
      usersStore.set(userId, {
        id: userId,
        status: 'ACTIVE',
        profilePictureKey: storedKey,
      });
      storageMock.getObject.mockRejectedValueOnce(
        new ApiErrorException(
          HttpStatus.NOT_FOUND,
          'PROFILE_PICTURE_NOT_FOUND',
          'Profile picture not found',
        ),
      );
      await request(app.getHttpServer())
        .get('/v1/users/me/profile-picture/avatar-123.webp')
        .expect(404);
    });

    it('returns 503 when upstream storage is unavailable', async () => {
      storageMock.getObject.mockRejectedValueOnce(
        new ApiErrorException(
          HttpStatus.SERVICE_UNAVAILABLE,
          'STORAGE_UNAVAILABLE',
          'Profile picture storage service is unavailable',
        ),
      );
      const res = await request(app.getHttpServer())
        .get('/v1/users/me/profile-picture/avatar-123.webp')
        .expect(503);
      expect(res.body.error.code).toBe('STORAGE_UNAVAILABLE');
    });
  });
});
