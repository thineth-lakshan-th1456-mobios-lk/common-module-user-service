import {
  DeleteObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { HttpStatus, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ApiErrorException } from '../src/common/errors/api-error.exception';
import { MinioStorageAdapter } from '../src/storage/minio-storage.adapter';
import {
  OBJECT_STORAGE,
  ObjectStoragePort,
} from '../src/storage/object-storage.interface';
import { StorageModule } from '../src/storage/storage.module';

const mockS3Send = jest.fn();
const mockS3ClientInstances: Array<{ config: Record<string, unknown> }> = [];

jest.mock('@aws-sdk/client-s3', () => {
  const actual = jest.requireActual('@aws-sdk/client-s3');
  return {
    ...actual,
    S3Client: jest.fn().mockImplementation((config: Record<string, unknown>) => {
      mockS3ClientInstances.push({ config });
      return { send: mockS3Send };
    }),
  };
});

describe('MinioStorageAdapter & StorageModule', () => {
  const originalEnv = { ...process.env };
  const testAccessKey = 'user-service-minio-app';
  const testSecretKey = 'super-secret-app-credential-value';

  const setValidEnv = () => {
    process.env.MINIO_ENDPOINT = 'http://minio:9000/';
    process.env.MINIO_PUBLIC_URL = 'https://cdn.example.com/';
    process.env.MINIO_BUCKET = 'user-profile-pictures';
    process.env.MINIO_ACCESS_KEY = testAccessKey;
    process.env.MINIO_SECRET_KEY = testSecretKey;
    process.env.MINIO_REGION = 'us-east-1';
    process.env.MINIO_USE_SSL = 'false';
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockS3ClientInstances.length = 0;
    process.env = { ...originalEnv };
    setValidEnv();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('configures S3Client with internal endpoint, forcePathStyle: true, and application credentials', () => {
    new MinioStorageAdapter();

    expect(S3Client).toHaveBeenCalledTimes(1);
    expect(mockS3ClientInstances[0].config).toEqual({
      endpoint: 'http://minio:9000',
      region: 'us-east-1',
      credentials: {
        accessKeyId: testAccessKey,
        secretAccessKey: testSecretKey,
      },
      forcePathStyle: true,
    });
  });

  it('uploads object with expected bucket, key, contentType, and buffer, returning public URL', async () => {
    mockS3Send.mockResolvedValueOnce({ ETag: '"etag-123"' });
    const adapter = new MinioStorageAdapter();
    const buffer = Buffer.from('binary-webp-image');

    const result = await adapter.uploadObject({
      key: '/users/user-1/avatar.webp',
      body: buffer,
      contentType: 'image/webp',
      metadata: { userid: 'user-1' },
      cacheControl: 'public, max-age=31536000',
    });

    expect(mockS3Send).toHaveBeenCalledTimes(1);
    const command = mockS3Send.mock.calls[0][0];
    expect(command).toBeInstanceOf(PutObjectCommand);
    expect(command.input).toEqual({
      Bucket: 'user-profile-pictures',
      Key: 'users/user-1/avatar.webp',
      Body: buffer,
      ContentType: 'image/webp',
      Metadata: { userid: 'user-1' },
      CacheControl: 'public, max-age=31536000',
    });

    expect(result).toEqual({
      key: 'users/user-1/avatar.webp',
      bucket: 'user-profile-pictures',
      url: 'https://cdn.example.com/user-profile-pictures/users/user-1/avatar.webp',
      etag: 'etag-123',
      size: buffer.length,
    });
  });

  it('deletes object with expected bucket and key', async () => {
    mockS3Send.mockResolvedValueOnce({});
    const adapter = new MinioStorageAdapter();

    await adapter.deleteObject('users/user-1/old.png');

    expect(mockS3Send).toHaveBeenCalledTimes(1);
    const command = mockS3Send.mock.calls[0][0];
    expect(command).toBeInstanceOf(DeleteObjectCommand);
    expect(command.input).toEqual({
      Bucket: 'user-profile-pictures',
      Key: 'users/user-1/old.png',
    });
  });

  it('encodes URL path segments without mutating the S3 object key', () => {
    const adapter = new MinioStorageAdapter();
    const rawKey = 'users/user 1/avatar#1.png';

    expect(adapter.getPublicUrl(rawKey)).toBe(
      'https://cdn.example.com/user-profile-pictures/users/user%201/avatar%231.png',
    );
  });

  it.each([
    'MINIO_ENDPOINT',
    'MINIO_PUBLIC_URL',
    'MINIO_BUCKET',
    'MINIO_ACCESS_KEY',
    'MINIO_SECRET_KEY',
  ])('throws on missing required configuration: %s', (missingKey) => {
    delete process.env[missingKey];
    expect(() => new MinioStorageAdapter()).toThrow(
      `Missing required configuration: ${missingKey}`,
    );
  });

  it('validates MINIO_USE_SSL and URL format', () => {
    process.env.MINIO_USE_SSL = 'invalid';
    expect(() => new MinioStorageAdapter()).toThrow('Invalid MINIO_USE_SSL');

    process.env.MINIO_USE_SSL = 'true';
    process.env.MINIO_ENDPOINT = 'http://minio:9000';
    expect(() => new MinioStorageAdapter()).toThrow(
      'MINIO_USE_SSL=true requires an https:// endpoint',
    );
  });

  it('propagates upload errors as 503 STORAGE_UNAVAILABLE without leaking secrets in errors or logs', async () => {
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    mockS3Send.mockRejectedValueOnce(
      new Error(`Auth failed for ${testAccessKey} secret=${testSecretKey}`),
    );
    const adapter = new MinioStorageAdapter();

    let caught: unknown;
    try {
      await adapter.uploadObject({
        key: 'users/u1/pic.png',
        body: Buffer.from('bytes'),
        contentType: 'image/png',
      });
    } catch (err) {
      caught = err;
    } finally {
      const logged = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
      errorSpy.mockRestore();
      expect(logged).not.toContain(testAccessKey);
      expect(logged).not.toContain(testSecretKey);
    }

    expect(caught).toBeInstanceOf(ApiErrorException);
    const apiErr = caught as ApiErrorException;
    expect(apiErr.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(apiErr.code).toBe('STORAGE_UNAVAILABLE');
    expect(apiErr.message).not.toContain(testAccessKey);
    expect(apiErr.message).not.toContain(testSecretKey);
  });

  it('propagates delete errors as 503 STORAGE_UNAVAILABLE without leaking secrets in errors or logs', async () => {
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    mockS3Send.mockRejectedValueOnce(
      new Error(`Denied for ${testAccessKey}:${testSecretKey}`),
    );
    const adapter = new MinioStorageAdapter();

    let caught: unknown;
    try {
      await adapter.deleteObject('users/u1/pic.png');
    } catch (err) {
      caught = err;
    } finally {
      const logged = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
      errorSpy.mockRestore();
      expect(logged).not.toContain(testAccessKey);
      expect(logged).not.toContain(testSecretKey);
    }

    expect(caught).toBeInstanceOf(ApiErrorException);
    const apiErr = caught as ApiErrorException;
    expect(apiErr.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(apiErr.code).toBe('STORAGE_UNAVAILABLE');
    expect(apiErr.message).not.toContain(testAccessKey);
    expect(apiErr.message).not.toContain(testSecretKey);
  });

  it('provides and exports OBJECT_STORAGE via StorageModule without live Silo', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [StorageModule],
    }).compile();

    const storage = moduleRef.get<ObjectStoragePort>(OBJECT_STORAGE);
    expect(storage).toBeInstanceOf(MinioStorageAdapter);
    expect(storage.getPublicUrl('users/u1/pic.webp')).toBe(
      'https://cdn.example.com/user-profile-pictures/users/u1/pic.webp',
    );
  });
});
