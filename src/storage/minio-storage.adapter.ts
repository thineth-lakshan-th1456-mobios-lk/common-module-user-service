import {
  DeleteObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { ApiErrorException } from '../common/errors/api-error.exception';
import {
  ObjectStoragePort,
  UploadObjectInput,
  UploadObjectResult,
} from './object-storage.interface';

export interface MinioStorageConfig {
  endpoint: string;
  publicUrl: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  region: string;
  useSsl: boolean;
}

@Injectable()
export class MinioStorageAdapter implements ObjectStoragePort {
  private readonly logger = new Logger(MinioStorageAdapter.name);
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly publicBaseUrl: string;
  private readonly config: MinioStorageConfig;

  constructor(
    @Optional() clientOverride?: S3Client,
    @Optional() configOverride?: Partial<MinioStorageConfig>,
  ) {
    this.config = MinioStorageAdapter.resolveConfig(configOverride);
    this.bucket = this.config.bucket;
    this.publicBaseUrl = this.config.publicUrl;
    this.client =
      clientOverride ??
      new S3Client({
        endpoint: this.config.endpoint,
        region: this.config.region,
        credentials: {
          accessKeyId: this.config.accessKey,
          secretAccessKey: this.config.secretKey,
        },
        forcePathStyle: true,
      });
  }

  static resolveConfig(
    override?: Partial<MinioStorageConfig>,
  ): MinioStorageConfig {
    const rawEndpoint = (
      override?.endpoint ?? process.env.MINIO_ENDPOINT
    )?.trim();
    const rawPublicUrl = (
      override?.publicUrl ?? process.env.MINIO_PUBLIC_URL
    )?.trim();
    const bucket = (override?.bucket ?? process.env.MINIO_BUCKET)?.trim();
    const accessKey = (
      override?.accessKey ?? process.env.MINIO_ACCESS_KEY
    )?.trim();
    const secretKey = (
      override?.secretKey ?? process.env.MINIO_SECRET_KEY
    )?.trim();
    const region =
      (override?.region ?? process.env.MINIO_REGION)?.trim() || 'us-east-1';
    const useSsl = MinioStorageAdapter.parseUseSsl(
      override?.useSsl ?? process.env.MINIO_USE_SSL,
    );

    if (!rawEndpoint) {
      throw new Error('Missing required configuration: MINIO_ENDPOINT');
    }
    if (!rawPublicUrl) {
      throw new Error('Missing required configuration: MINIO_PUBLIC_URL');
    }
    if (!bucket) {
      throw new Error('Missing required configuration: MINIO_BUCKET');
    }
    if (!accessKey) {
      throw new Error('Missing required configuration: MINIO_ACCESS_KEY');
    }
    if (!secretKey) {
      throw new Error('Missing required configuration: MINIO_SECRET_KEY');
    }

    const endpoint = MinioStorageAdapter.normalizeEndpointUrl(
      rawEndpoint,
      useSsl,
      'MINIO_ENDPOINT',
    );
    const publicUrl = MinioStorageAdapter.normalizeHttpUrl(
      rawPublicUrl,
      'MINIO_PUBLIC_URL',
    );

    return {
      endpoint,
      publicUrl,
      bucket,
      accessKey,
      secretKey,
      region,
      useSsl,
    };
  }

  private static parseUseSsl(rawValue: boolean | string | undefined): boolean {
    if (typeof rawValue === 'boolean') {
      return rawValue;
    }
    if (rawValue === undefined || rawValue.trim() === '') {
      return false;
    }
    const normalized = rawValue.trim().toLowerCase();
    if (normalized === 'true') {
      return true;
    }
    if (normalized === 'false') {
      return false;
    }
    throw new Error(
      `Invalid MINIO_USE_SSL value "${rawValue}". Expected "true" or "false".`,
    );
  }

  private static normalizeEndpointUrl(
    rawUrl: string,
    useSsl: boolean,
    envName: string,
  ): string {
    const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUrl)
      ? rawUrl
      : `${useSsl ? 'https' : 'http'}://${rawUrl}`;
    const normalized = MinioStorageAdapter.normalizeHttpUrl(
      withScheme,
      envName,
    );
    if (useSsl && !normalized.startsWith('https://')) {
      throw new Error(
        `Invalid ${envName}: MINIO_USE_SSL=true requires an https:// endpoint`,
      );
    }
    return normalized;
  }

  private static normalizeHttpUrl(rawUrl: string, envName: string): string {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error(`Invalid ${envName} URL`);
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Invalid ${envName} protocol: expected http or https`);
    }

    return rawUrl.replace(/\/+$/, '');
  }

  private normalizeObjectKey(key: string): string {
    const normalized = key.trim().replace(/^\/+/, '');
    if (!normalized) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'INVALID_STORAGE_KEY',
        'Object storage key must not be empty',
      );
    }
    return normalized;
  }

  getPublicUrl(key: string): string {
    const normalizedKey = this.normalizeObjectKey(key);
    const encodedKey = normalizedKey
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/');
    return `${this.publicBaseUrl}/${encodeURIComponent(this.bucket)}/${encodedKey}`;
  }

  async uploadObject(input: UploadObjectInput): Promise<UploadObjectResult> {
    const normalizedKey = this.normalizeObjectKey(input.key);

    try {
      const result = await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: normalizedKey,
          Body: input.body,
          ContentType: input.contentType,
          Metadata: input.metadata,
          CacheControl: input.cacheControl,
        }),
      );

      this.logger.log(
        `Uploaded object key=${normalizedKey} bucket=${this.bucket} size=${input.body.length}`,
      );

      return {
        key: normalizedKey,
        bucket: this.bucket,
        url: this.getPublicUrl(normalizedKey),
        etag: result?.ETag?.replace(/^"+|"+$/g, ''),
        size: input.body.length,
      };
    } catch (error) {
      const safeErrorName =
        error instanceof Error ? error.name : 'UnknownStorageError';
      this.logger.error(
        `Failed to upload object key=${normalizedKey} bucket=${this.bucket} error=${safeErrorName}`,
      );
      throw new ApiErrorException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'STORAGE_UNAVAILABLE',
        'Failed to upload object to storage',
      );
    }
  }

  async deleteObject(key: string): Promise<void> {
    const normalizedKey = this.normalizeObjectKey(key);

    try {
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: normalizedKey,
        }),
      );
      this.logger.log(
        `Deleted object key=${normalizedKey} bucket=${this.bucket}`,
      );
    } catch (error) {
      const safeErrorName =
        error instanceof Error ? error.name : 'UnknownStorageError';
      this.logger.error(
        `Failed to delete object key=${normalizedKey} bucket=${this.bucket} error=${safeErrorName}`,
      );
      throw new ApiErrorException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'STORAGE_UNAVAILABLE',
        'Failed to delete object from storage',
      );
    }
  }
}
