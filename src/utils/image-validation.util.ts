import { HttpStatus } from '@nestjs/common';
import type sharpNamespace from 'sharp';
import { ApiErrorException } from '../common/errors/api-error.exception';

const sharpModule = require('sharp') as
  typeof sharpNamespace | { default: typeof sharpNamespace };
const sharp =
  typeof sharpModule === 'function' ? sharpModule : sharpModule.default;

export const DEFAULT_PROFILE_PICTURE_MAX_BYTES = 5 * 1024 * 1024;
export const MAX_PROFILE_IMAGE_WIDTH = 4096;
export const MAX_PROFILE_IMAGE_HEIGHT = 4096;
export const MAX_PROFILE_IMAGE_PIXELS = 16_777_216;

export type AllowedImageMimeType =
  | 'image/jpeg'
  | 'image/png'
  | 'image/webp'
  | 'image/gif'
  | 'image/tiff'
  | 'image/avif';
export type SafeImageExtension = 'jpg';
export const PROFILE_PICTURE_JPEG_QUALITY = 85;

export interface ValidatedProfileImage {
  buffer: Buffer;
  contentType: 'image/jpeg';
  extension: 'jpg';
  width: number;
  height: number;
  size: number;
}

interface ImageFormatSpec {
  mimeType: AllowedImageMimeType;
  sharpFormat: 'jpeg' | 'png' | 'webp' | 'gif' | 'tiff' | 'heif';
}

const MIME_ALIASES: Record<string, AllowedImageMimeType> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/x-png': 'image/png',
  'image/x-tiff': 'image/tiff',
};

const FORMAT_SPECS: Record<AllowedImageMimeType, ImageFormatSpec> = {
  'image/jpeg': {
    mimeType: 'image/jpeg',
    sharpFormat: 'jpeg',
  },
  'image/png': {
    mimeType: 'image/png',
    sharpFormat: 'png',
  },
  'image/webp': {
    mimeType: 'image/webp',
    sharpFormat: 'webp',
  },
  'image/gif': {
    mimeType: 'image/gif',
    sharpFormat: 'gif',
  },
  'image/tiff': {
    mimeType: 'image/tiff',
    sharpFormat: 'tiff',
  },
  'image/avif': {
    mimeType: 'image/avif',
    sharpFormat: 'heif',
  },
};

export function resolveProfilePictureMaxBytes(): number {
  const raw = process.env.PROFILE_PICTURE_MAX_BYTES?.trim();
  if (!raw) {
    return DEFAULT_PROFILE_PICTURE_MAX_BYTES;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_PROFILE_PICTURE_MAX_BYTES;
  }
  return Math.floor(parsed);
}

export function detectImageMimeFromMagicBytes(
  buffer: Buffer,
): AllowedImageMimeType | null {
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return 'image/jpeg';
  }

  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }

  if (buffer.length >= 6) {
    const gifHeader = buffer.subarray(0, 6).toString('ascii');
    if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') {
      return 'image/gif';
    }
  }

  if (
    buffer.length >= 4 &&
    ((buffer[0] === 0x49 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x2a &&
      buffer[3] === 0x00) ||
      (buffer[0] === 0x4d &&
        buffer[1] === 0x4d &&
        buffer[2] === 0x00 &&
        buffer[3] === 0x2a))
  ) {
    return 'image/tiff';
  }

  if (
    buffer.length >= 12 &&
    buffer.subarray(4, 8).toString('ascii') === 'ftyp'
  ) {
    const boxSize = buffer.readUInt32BE(0);
    const ftypEnd = Math.min(
      buffer.length,
      boxSize >= 12 ? boxSize : buffer.length,
    );
    const ftypBrands = buffer.subarray(8, ftypEnd).toString('ascii');
    if (ftypBrands.includes('avif') || ftypBrands.includes('avis')) {
      return 'image/avif';
    }
  }

  return null;
}

function validationError(
  message: string,
  detailMessage?: string,
): ApiErrorException {
  return new ApiErrorException(
    HttpStatus.BAD_REQUEST,
    'VALIDATION_ERROR',
    message,
    [
      {
        field: 'file',
        code: 'VALIDATION_ERROR',
        message: detailMessage ?? message,
      },
    ],
  );
}

export async function validateAndSanitizeProfileImage(
  file: Express.Multer.File | undefined,
): Promise<ValidatedProfileImage> {
  if (!file) {
    throw validationError('Profile picture file is required');
  }

  if (
    !Buffer.isBuffer(file.buffer) ||
    file.buffer.length === 0 ||
    file.size === 0
  ) {
    throw validationError('Profile picture file must not be empty');
  }

  const maxBytes = resolveProfilePictureMaxBytes();
  if (file.size > maxBytes || file.buffer.length > maxBytes) {
    throw validationError(
      `Profile picture must not exceed ${maxBytes} bytes`,
      `Maximum allowed file size is ${maxBytes} bytes`,
    );
  }

  const declaredMime = (file.mimetype || '').split(';')[0].trim().toLowerCase();
  const rawDeclaredMime = (file.mimetype || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const declaredMime = MIME_ALIASES[rawDeclaredMime] ?? rawDeclaredMime;
  if (!Object.prototype.hasOwnProperty.call(FORMAT_SPECS, declaredMime)) {
    throw validationError(
      'Unsupported image MIME type. Allowed types: image/jpeg, image/png, image/webp, image/gif, image/tiff, image/avif',
    );
  }

  const spec = FORMAT_SPECS[declaredMime as AllowedImageMimeType];
  const detectedMime = detectImageMimeFromMagicBytes(file.buffer);
  if (!detectedMime || detectedMime !== spec.mimeType) {
    throw validationError(
      'Uploaded file signature does not match an allowed JPEG, PNG, WebP, GIF, TIFF, or AVIF image',
    );
  }

  try {
    const pipeline = sharp(file.buffer, {
      failOn: 'error',
      limitInputPixels: MAX_PROFILE_IMAGE_PIXELS,
      pages: 1,
    });
    const metadata = await pipeline.metadata();

    if (metadata.format !== spec.sharpFormat) {
      throw validationError(
        'Uploaded file content does not match image format',
      );
    }

    const width = metadata.width ?? 0;
    const height = metadata.height ?? 0;
    if (width <= 0 || height <= 0) {
      throw validationError('Uploaded image has invalid dimensions');
    }

    if (
      width > MAX_PROFILE_IMAGE_WIDTH ||
      height > MAX_PROFILE_IMAGE_HEIGHT ||
      width * height > MAX_PROFILE_IMAGE_PIXELS
    ) {
      throw validationError(
        `Image dimensions exceed allowed limits (${MAX_PROFILE_IMAGE_WIDTH}x${MAX_PROFILE_IMAGE_HEIGHT})`,
      );
    }

    // Decode first frame, apply EXIF orientation, flatten alpha onto white,
    // convert to JPEG, and strip EXIF/GPS/XMP/IPTC metadata (no .withMetadata()).
    const sanitizedBuffer = await sharp(file.buffer, {
      failOn: 'error',
      limitInputPixels: MAX_PROFILE_IMAGE_PIXELS,
      pages: 1,
    })
      .rotate()
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .jpeg({ quality: PROFILE_PICTURE_JPEG_QUALITY })
      .toBuffer();

    if (sanitizedBuffer.length === 0 || sanitizedBuffer.length > maxBytes) {
      throw validationError('Processed image exceeds maximum allowed size');
    }

    return {
      buffer: sanitizedBuffer,
      contentType: 'image/jpeg',
      extension: 'jpg',
      width,
      height,
      size: sanitizedBuffer.length,
    };
  } catch (error) {
    if (error instanceof ApiErrorException) {
      throw error;
    }
    throw validationError('Invalid or corrupted image file');
  }
}

const ALLOWED_PROFILE_PICTURE_FILENAME_REGEX =
  /^[A-Za-z0-9][A-Za-z0-9._-]*\.(jpg|jpeg|png|webp)$/i;
const MAX_PROFILE_PICTURE_FILENAME_LENGTH = 128;

export function validateProfilePictureFilename(rawFilename: string): string {
  if (typeof rawFilename !== 'string') {
    throw validationError('Invalid profile picture filename');
  }

  const trimmed = rawFilename.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_PROFILE_PICTURE_FILENAME_LENGTH
  ) {
    throw validationError('Invalid profile picture filename');
  }

  const lower = trimmed.toLowerCase();
  if (
    trimmed.includes('\0') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    lower.includes('%2f') ||
    lower.includes('%5c') ||
    lower.includes('%2e%2e')
  ) {
    throw validationError('Invalid profile picture filename');
  }

  if (!ALLOWED_PROFILE_PICTURE_FILENAME_REGEX.test(trimmed)) {
    throw validationError(
      'Invalid profile picture filename. Allowed extensions: .jpg, .jpeg, .png, .webp',
    );
  }

  return trimmed;
}
