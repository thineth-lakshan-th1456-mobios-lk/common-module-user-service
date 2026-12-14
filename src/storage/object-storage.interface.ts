import type { Readable } from 'stream';

export const OBJECT_STORAGE = 'OBJECT_STORAGE';

export interface UploadObjectInput {
  key: string;
  body: Buffer;
  contentType: string;
  metadata?: Record<string, string>;
  cacheControl?: string;
}

export interface UploadObjectResult {
  key: string;
  bucket: string;
  url: string;
  etag?: string;
  size: number;
}

export interface GetObjectResult {
  key: string;
  body: Readable;
  contentType: string;
  contentLength?: number;
  etag?: string;
}

export interface ObjectStoragePort {
  uploadObject(input: UploadObjectInput): Promise<UploadObjectResult>;
  getObject(key: string): Promise<GetObjectResult>;
  deleteObject(key: string): Promise<void>;
  getPublicUrl(key: string): string;
}
