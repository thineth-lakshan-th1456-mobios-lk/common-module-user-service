import { HttpStatus, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import type sharpNamespace from 'sharp';
import request = require('supertest');
import { DataSource } from 'typeorm';
import {
  AuthenticatedRequest,
  JwtAuthGuard,
} from '../src/common/guards/jwt-auth.guard';
import { ApiErrorException } from '../src/common/errors/api-error.exception';
import { OutboxEntity, UserEntity } from '../src/database/entities';
import { DatabaseService } from '../src/database/database.service';
import {
  OBJECT_STORAGE,
  ObjectStoragePort,
} from '../src/storage/object-storage.interface';
import { UsersMeProfileController } from '../src/controllers/users-me-profile.controller';
import { UsersService } from '../src/services/users.service';
import {
  ValidatedProfileImage,
  validateAndSanitizeProfileImage,
} from '../src/utils/image-validation.util';

const sharpModule = require('sharp') as
  | typeof sharpNamespace
  | { default: typeof sharpNamespace };
const sharp =
  typeof sharpModule === 'function' ? sharpModule : sharpModule.default;

async function createSampleImage(
  format: 'jpeg' | 'png' | 'webp' | 'gif' | 'tiff' | 'avif',
  width = 16,
  height = 16,
): Promise<Buffer> {
  const base = sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 100, g: 160, b: 220 },
    },
  });

  if (format === 'jpeg') {
    return base.jpeg().toBuffer();
  }
  if (format === 'png') {
    return base.png().toBuffer();
  }
  if (format === 'webp') {
    return base.webp().toBuffer();
  }
  if (format === 'gif') {
    return base.gif().toBuffer();
  }
  if (format === 'tiff') {
    return base.tiff().toBuffer();
  }
  return base.avif().toBuffer();
}

function toMulterFile(
  buffer: Buffer,
  mimetype: string,
  originalname = 'avatar.jpg',
  size = buffer.length,
): Express.Multer.File {
  return {
    fieldname: 'file',
    originalname,
    encoding: '7bit',
    mimetype,
    size,
    buffer,
    destination: '',
    filename: '',
    path: '',
    stream: undefined as never,
  };
}

describe('REQ-11 Image Validation Utility', () => {
  const originalMax = process.env.PROFILE_PICTURE_MAX_BYTES;

  afterEach(() => {
    if (originalMax === undefined) {
      delete process.env.PROFILE_PICTURE_MAX_BYTES;
    } else {
      process.env.PROFILE_PICTURE_MAX_BYTES = originalMax;
    }
  });

  it('accepts JPEG, PNG, WebP, GIF, TIFF, and AVIF and converts all to JPEG (.jpg)', async () => {
    const cases: Array<[Parameters<typeof createSampleImage>[0], string, string]> = [
      ['jpeg', 'image/jpeg', 'photo.jpeg'],
      ['png', 'image/png', 'photo.png'],
      ['webp', 'image/webp', 'photo.webp'],
      ['gif', 'image/gif', 'anim.gif'],
      ['tiff', 'image/tiff', 'scan.tiff'],
      ['avif', 'image/avif', 'modern.avif'],
    ];

    for (const [format, mime, filename] of cases) {
      const sanitized = await validateAndSanitizeProfileImage(
        toMulterFile(await createSampleImage(format), mime, filename),
      );
      expect(sanitized.contentType).toBe('image/jpeg');
      expect(sanitized.extension).toBe('jpg');
      const meta = await sharp(sanitized.buffer).metadata();
      expect(meta.format).toBe('jpeg');
      expect(meta.pages ?? 1).toBe(1);
    }
  });

  it('flattens transparent PNG background to white before JPEG conversion', async () => {
    const transparentPng = await sharp({
      create: {
        width: 16,
        height: 16,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    })
      .png()
      .toBuffer();

    const sanitized = await validateAndSanitizeProfileImage(
      toMulterFile(transparentPng, 'image/png', 'transparent.png'),
    );
    expect(sanitized.contentType).toBe('image/jpeg');
    expect(sanitized.extension).toBe('jpg');

    const { data, info } = await sharp(sanitized.buffer)
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(info.channels).toBe(3);
    // White background (allow minor JPEG quantization tolerance)
    expect(data[0]).toBeGreaterThanOrEqual(250);
    expect(data[1]).toBeGreaterThanOrEqual(250);
    expect(data[2]).toBeGreaterThanOrEqual(250);
  });

  it('extracts first frame only from multi-frame animated GIF', async () => {
    // Create a 2-page vertical-join GIF via raw.pageHeight
    const twoFrameRaw = Buffer.concat([
      Buffer.alloc(16 * 16 * 3, 200),
      Buffer.alloc(16 * 16 * 3, 10),
    ]);
    const multiFrameGif = await sharp(twoFrameRaw, {
      raw: { width: 16, height: 32, channels: 3, pageHeight: 16 } as never,
    })
      .gif()
      .toBuffer();

    expect((await sharp(multiFrameGif).metadata()).pages).toBe(2);

    const sanitized = await validateAndSanitizeProfileImage(
      toMulterFile(multiFrameGif, 'image/gif', 'animated.gif'),
    );
    const outMeta = await sharp(sanitized.buffer).metadata();
    expect(outMeta.format).toBe('jpeg');
    expect(outMeta.width).toBe(16);
    expect(outMeta.height).toBe(16);
  });

  it('strips EXIF/GPS metadata from uploaded images', async () => {
    const withExif = await sharp({
      create: {
        width: 24,
        height: 24,
        channels: 3,
        background: { r: 10, g: 20, b: 30 },
      },
    })
      .jpeg()
      .withMetadata({
        exif: {
          IFD0: { Make: 'SecretCam', Software: 'SecretOS' },
        },
      })
      .toBuffer();

    expect((await sharp(withExif).metadata()).exif).toBeDefined();

    const sanitized = await validateAndSanitizeProfileImage(
      toMulterFile(withExif, 'image/jpeg', '../../secret.jpg'),
    );

    const afterMeta = await sharp(sanitized.buffer).metadata();
    expect(afterMeta.exif).toBeUndefined();
    expect(afterMeta.format).toBe('jpeg');
  });

  it('rejects empty, oversized, unsupported MIME, MIME/signature mismatch, corrupt, and oversized-dimension/pixel images', async () => {
    await expect(
      validateAndSanitizeProfileImage(toMulterFile(Buffer.alloc(0), 'image/jpeg')),
    ).rejects.toThrow('Profile picture file must not be empty');

    process.env.PROFILE_PICTURE_MAX_BYTES = '120';
    await expect(
      validateAndSanitizeProfileImage(
        toMulterFile(await createSampleImage('png', 64, 64), 'image/png'),
      ),
    ).rejects.toThrow('Profile picture must not exceed 120 bytes');
    delete process.env.PROFILE_PICTURE_MAX_BYTES;

    await expect(
      validateAndSanitizeProfileImage(
        toMulterFile(Buffer.from('%PDF-1.4'), 'application/pdf', 'doc.pdf'),
      ),
    ).rejects.toThrow('Unsupported image MIME type');

    await expect(
      validateAndSanitizeProfileImage(
        toMulterFile(
          Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
          'image/svg+xml',
          'vector.svg',
        ),
      ),
    ).rejects.toThrow('Unsupported image MIME type');

    await expect(
      validateAndSanitizeProfileImage(
        toMulterFile(Buffer.from('BM\x00\x00\x00\x00'), 'image/bmp', 'img.bmp'),
      ),
    ).rejects.toThrow('Unsupported image MIME type');

    await expect(
      validateAndSanitizeProfileImage(
        toMulterFile(await createSampleImage('png'), 'image/jpeg', 'fake.jpg'),
      ),
    ).rejects.toThrow('Uploaded file signature does not match');

    await expect(
      validateAndSanitizeProfileImage(
        toMulterFile(
          Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('corrupt')]),
          'image/jpeg',
        ),
      ),
    ).rejects.toThrow('Invalid or corrupted image file');

    await expect(
      validateAndSanitizeProfileImage(
        toMulterFile(await createSampleImage('png', 4097, 8), 'image/png'),
      ),
    ).rejects.toThrow('Image dimensions exceed allowed limits');

    await expect(
      validateAndSanitizeProfileImage(
        toMulterFile(await createSampleImage('png', 8, 4097), 'image/png'),
      ),
    ).rejects.toThrow('Image dimensions exceed allowed limits');

    await expect(
      validateAndSanitizeProfileImage(
        toMulterFile(await createSampleImage('png', 4100, 4100), 'image/png'),
      ),
    ).rejects.toThrow('Invalid or corrupted image file');
  });
});

describe('REQ-11 PATCH /v1/users/me/profile-picture (Controller & Service)', () => {
  const authUserId = '11111111-1111-4111-8111-111111111111';
  let app: INestApplication;
  let usersService: UsersService;
  let dbMock: { query: jest.Mock; withTransaction: jest.Mock };
  let storageMock: jest.Mocked<ObjectStoragePort>;
  let allowAuth = true;

  beforeEach(async () => {
    allowAuth = true;
    dbMock = {
      query: jest.fn(),
      withTransaction: jest.fn(),
    };
    storageMock = {
      uploadObject: jest.fn(),
      getObject: jest.fn(),
      deleteObject: jest.fn(),
      getPublicUrl: jest.fn(
        (key: string) => `http://localhost:9000/user-profile-pictures/${key}`,
      ),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [UsersMeProfileController],
      providers: [
        UsersService,
        { provide: 'AUTH_SERVICE', useValue: { connect: jest.fn(), close: jest.fn() } },
        { provide: DatabaseService, useValue: dbMock },
        { provide: OBJECT_STORAGE, useValue: storageMock },
        { provide: getRepositoryToken(UserEntity), useValue: {} },
        { provide: getRepositoryToken(OutboxEntity), useValue: {} },
        { provide: DataSource, useValue: {} },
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
          const req = ctx.switchToHttp().getRequest();
          req.user = {
            sub: authUserId,
            email: 'oauth@example.com',
            jti: 'jti-1',
            permissions: [],
            provider: 'google',
            emailVerified: true,
          };
          return true;
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    usersService = moduleRef.get(UsersService);
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('rejects unauthenticated requests with 401', async () => {
    allowAuth = false;
    const png = await createSampleImage('png');

    const res = await request(app.getHttpServer())
      .patch('/v1/users/me/profile-picture')
      .attach('file', png, { filename: 'avatar.png', contentType: 'image/png' });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('AUTH_TOKEN_MISSING');
    expect(storageMock.uploadObject).not.toHaveBeenCalled();
  });

  it('rejects missing file, multiple files, oversized upload, and invalid image with 400', async () => {
    const png = await createSampleImage('png');

    const missingRes = await request(app.getHttpServer()).patch(
      '/v1/users/me/profile-picture',
    );
    expect(missingRes.status).toBe(400);
    expect(missingRes.body.error.code).toBe('VALIDATION_ERROR');

    const multiRes = await request(app.getHttpServer())
      .patch('/v1/users/me/profile-picture')
      .attach('file', png, { filename: 'a.png', contentType: 'image/png' })
      .attach('file', png, { filename: 'b.png', contentType: 'image/png' });
    expect(multiRes.status).toBe(400);
    expect(multiRes.body.error.code).toBe('VALIDATION_ERROR');

    const oversizedBuf = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff]),
      Buffer.alloc(5 * 1024 * 1024 + 10),
    ]);
    const oversizedRes = await request(app.getHttpServer())
      .patch('/v1/users/me/profile-picture')
      .attach('file', oversizedBuf, {
        filename: 'big.jpg',
        contentType: 'image/jpeg',
      });
    expect(oversizedRes.status).toBe(400);
    expect(oversizedRes.body.error.code).toBe('VALIDATION_ERROR');

    const invalidRes = await request(app.getHttpServer())
      .patch('/v1/users/me/profile-picture')
      .attach('file', Buffer.from('%PDF-1.4'), {
        filename: 'doc.pdf',
        contentType: 'application/pdf',
      });
    expect(invalidRes.status).toBe(400);
    expect(invalidRes.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('completes first upload using req.user.sub only (ignoring client userId and originalname)', async () => {
    const jpeg = await createSampleImage('jpeg');
    dbMock.query.mockResolvedValueOnce({
      rows: [{ id: authUserId, status: 'ACTIVE' }],
    });
    storageMock.uploadObject.mockImplementation(async ({ key, body }) => ({
      key,
      bucket: 'user-profile-pictures',
      url: `http://localhost:9000/user-profile-pictures/${key}`,
      size: body.length,
    }));

    const txClient = {
      query: jest
        .fn()
        .mockResolvedValueOnce({
          rows: [{ id: authUserId, status: 'ACTIVE', profile_picture_key: null }],
        })
        .mockResolvedValueOnce({
          rows: [
            {
              id: authUserId,
              profile_picture_url: `http://localhost:9000/user-profile-pictures/users/${authUserId}/first.jpg`,
              profile_picture_key: `users/${authUserId}/first.jpg`,
              profile_picture_updated_at: new Date('2026-12-08T10:00:00.000Z'),
            },
          ],
        }),
    };
    dbMock.withTransaction.mockImplementation(async (fn) => fn(txClient));

    const res = await request(app.getHttpServer())
      .patch('/v1/users/me/profile-picture')
      .field('userId', '99999999-9999-4999-8999-999999999999')
      .attach('file', jpeg, { filename: 'evil-name.jpg', contentType: 'image/jpeg' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.userId).toBe(authUserId);
    expect(res.body.data.profile_picture_url).toBeDefined();
    expect(res.body.data.profile_picture_updated_at).toBeDefined();
    expect(res.body.data.profile_picture_key).toBeUndefined();
    const uploadedKey = storageMock.uploadObject.mock.calls[0][0].key;
    expect(uploadedKey).toMatch(
      new RegExp(`^user-profile-pictures/${authUserId}/[0-9a-f-]+\\.jpg$`),
    );
    expect(uploadedKey).not.toContain('evil-name');
    expect(storageMock.uploadObject.mock.calls[0][0].contentType).toBe(
      'image/jpeg',
    );
    expect(storageMock.deleteObject).not.toHaveBeenCalled();
  });

  it('replaces existing profile picture and deletes old object only after DB commit', async () => {
    const webp = await createSampleImage('webp');
    const oldKey = `users/${authUserId}/old-pic.png`;
    const events: string[] = [];

    dbMock.query.mockResolvedValueOnce({
      rows: [{ id: authUserId, status: 'ACTIVE' }],
    });
    storageMock.uploadObject.mockImplementation(async ({ key, body }) => {
      events.push('upload');
      return {
        key,
        bucket: 'user-profile-pictures',
        url: `http://localhost:9000/user-profile-pictures/${key}`,
        size: body.length,
      };
    });
    storageMock.deleteObject.mockImplementation(async () => {
      events.push('deleteOld');
    });

    const txClient = {
      query: jest
        .fn()
        .mockResolvedValueOnce({
          rows: [{ id: authUserId, status: 'ACTIVE', profile_picture_key: oldKey }],
        })
        .mockResolvedValueOnce({
          rows: [
            {
              id: authUserId,
              profile_picture_url: `http://localhost:9000/user-profile-pictures/users/${authUserId}/new.webp`,
              profile_picture_key: `users/${authUserId}/new.webp`,
              profile_picture_updated_at: new Date('2026-12-08T10:01:00.000Z'),
            },
          ],
        }),
    };
    dbMock.withTransaction.mockImplementation(async (fn) => {
      const result = await fn(txClient);
      events.push('dbCommit');
      return result;
    });

    const res = await request(app.getHttpServer())
      .patch('/v1/users/me/profile-picture')
      .attach('file', webp, { filename: 'avatar.webp', contentType: 'image/webp' });

    expect(res.status).toBe(200);
    expect(events).toEqual(['upload', 'dbCommit', 'deleteOld']);
    expect(storageMock.deleteObject).toHaveBeenCalledWith(oldKey);
  });

  it('rejects nonexistent and inactive users before uploading to storage', async () => {
    const validated: ValidatedProfileImage = {
      buffer: await createSampleImage('jpeg'),
      contentType: 'image/jpeg',
      extension: 'jpg',
      width: 16,
      height: 16,
      size: 64,
    };

    dbMock.query.mockResolvedValueOnce({ rows: [] });
    await expect(
      usersService.updateProfilePicture(authUserId, validated, 'c1'),
    ).rejects.toThrow('Authenticated user profile was not found');
    expect(storageMock.uploadObject).not.toHaveBeenCalled();

    dbMock.query.mockResolvedValueOnce({
      rows: [{ id: authUserId, status: 'DEACTIVATED' }],
    });
    await expect(
      usersService.updateProfilePicture(authUserId, validated, 'c2'),
    ).rejects.toThrow('Profile picture cannot be updated when account status is DEACTIVATED');
    expect(storageMock.uploadObject).not.toHaveBeenCalled();
  });

  it('compensates by deleting newly uploaded object when DB fails and preserves original DB error even if cleanup fails', async () => {
    const validated: ValidatedProfileImage = {
      buffer: await createSampleImage('jpeg'),
      contentType: 'image/jpeg',
      extension: 'jpg',
      width: 16,
      height: 16,
      size: 64,
    };

    dbMock.query.mockResolvedValueOnce({
      rows: [{ id: authUserId, status: 'ACTIVE' }],
    });
    storageMock.uploadObject.mockImplementation(async ({ key, body }) => ({
      key,
      bucket: 'user-profile-pictures',
      url: `http://localhost:9000/user-profile-pictures/${key}`,
      size: body.length,
    }));
    dbMock.withTransaction.mockRejectedValueOnce(new Error('DB write failure'));
    storageMock.deleteObject.mockRejectedValueOnce(new Error('Cleanup failed'));

    await expect(
      usersService.updateProfilePicture(authUserId, validated, 'c-fail'),
    ).rejects.toThrow('DB write failure');

    const uploadedKey = storageMock.uploadObject.mock.calls[0][0].key;
    expect(storageMock.deleteObject).toHaveBeenCalledTimes(1);
    expect(storageMock.deleteObject).toHaveBeenCalledWith(uploadedKey);
  });

  it('returns success if previous-object deletion fails after DB commit', async () => {
    const validated: ValidatedProfileImage = {
      buffer: await createSampleImage('jpeg'),
      contentType: 'image/jpeg',
      extension: 'jpg',
      width: 16,
      height: 16,
      size: 64,
    };
    const oldKey = `users/${authUserId}/old.jpg`;

    dbMock.query.mockResolvedValueOnce({
      rows: [{ id: authUserId, status: 'ACTIVE' }],
    });
    storageMock.uploadObject.mockImplementation(async ({ key, body }) => ({
      key,
      bucket: 'user-profile-pictures',
      url: `http://localhost:9000/user-profile-pictures/${key}`,
      size: body.length,
    }));
    storageMock.deleteObject.mockRejectedValueOnce(new Error('MinIO transient'));

    const txClient = {
      query: jest
        .fn()
        .mockResolvedValueOnce({
          rows: [{ id: authUserId, status: 'ACTIVE', profile_picture_key: oldKey }],
        })
        .mockResolvedValueOnce({
          rows: [
            {
              id: authUserId,
              profile_picture_url: `http://localhost:9000/user-profile-pictures/users/${authUserId}/new.png`,
              profile_picture_key: `users/${authUserId}/new.png`,
              profile_picture_updated_at: new Date('2026-12-08T10:02:00.000Z'),
            },
          ],
        }),
    };
    dbMock.withTransaction.mockImplementation(async (fn) => fn(txClient));

    const result = await usersService.updateProfilePicture(
      authUserId,
      validated,
      'c-warn',
    );
    expect(result.success).toBe(true);
    expect(storageMock.deleteObject).toHaveBeenCalledWith(oldKey);
  });

  it('handles concurrent replacements safely via serialized row lock without leaving orphans', async () => {
    const validated1: ValidatedProfileImage = {
      buffer: await createSampleImage('jpeg'),
      contentType: 'image/jpeg',
      extension: 'jpg',
      width: 16,
      height: 16,
      size: 64,
    };
    const validated2: ValidatedProfileImage = {
      buffer: await createSampleImage('jpeg'),
      contentType: 'image/jpeg',
      extension: 'jpg',
      width: 16,
      height: 16,
      size: 64,
    };

    let storedKey: string | null = null;
    let lockChain = Promise.resolve();

    dbMock.query.mockResolvedValue({
      rows: [{ id: authUserId, status: 'ACTIVE' }],
    });
    storageMock.uploadObject.mockImplementation(async ({ key, body }) => ({
      key,
      bucket: 'user-profile-pictures',
      url: `http://localhost:9000/user-profile-pictures/${key}`,
      size: body.length,
    }));
    dbMock.withTransaction.mockImplementation(async (fn) => {
      const run = lockChain.then(async () => {
        const txClient = {
          query: jest.fn(async (sql: string, params: unknown[]) => {
            if (sql.includes('FOR UPDATE')) {
              return {
                rows: [
                  {
                    id: authUserId,
                    status: 'ACTIVE',
                    profile_picture_key: storedKey,
                  },
                ],
              };
            }
            storedKey = params[2] as string;
            return {
              rows: [
                {
                  id: authUserId,
                  profile_picture_url: params[1] as string,
                  profile_picture_key: storedKey,
                  profile_picture_updated_at: new Date(),
                },
              ],
            };
          }),
        };
        return fn(txClient);
      });
      lockChain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    });

    const [res1, res2] = await Promise.all([
      usersService.updateProfilePicture(authUserId, validated1, 'c-r1'),
      usersService.updateProfilePicture(authUserId, validated2, 'c-r2'),
    ]);

    expect(res1.success).toBe(true);
    expect(res2.success).toBe(true);
    expect((res1.data as Record<string, unknown>).profile_picture_key).toBeUndefined();
    expect((res2.data as Record<string, unknown>).profile_picture_key).toBeUndefined();
    const firstUploadedKey = storageMock.uploadObject.mock.calls[0][0].key;
    const secondUploadedKey = storageMock.uploadObject.mock.calls[1][0].key;
    expect(storedKey).toBe(secondUploadedKey);
    expect(storageMock.deleteObject).toHaveBeenCalledTimes(1);
    expect(storageMock.deleteObject).toHaveBeenCalledWith(firstUploadedKey);
  });
});
