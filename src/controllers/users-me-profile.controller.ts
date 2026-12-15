import {
  ArgumentsHost,
  Catch,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  Patch,
  PayloadTooLargeException,
  Req,
  Res,
  UploadedFile,
  UseFilters,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiProduces,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { randomUUID } from 'crypto';
import type { Response } from 'express';
import { memoryStorage } from 'multer';
import {
  AuthenticatedRequest,
  JwtAuthGuard,
} from '../common/guards/jwt-auth.guard';
import { ResponseMessage } from '../common/decorators/response-message.decorator';
import { ApiErrorException } from '../common/errors/api-error.exception';
import { ApiExceptionFilter } from '../common/filters/api-exception.filter';
import { UpdateProfilePictureResponseDto } from '../dto/update-profile-picture.dto';
import { UsersService } from '../services/users.service';
import {
  resolveProfilePictureMaxBytes,
  validateAndSanitizeProfileImage,
} from '../utils/image-validation.util';

@Catch()
class ProfilePictureExceptionFilter extends ApiExceptionFilter {
  override catch(exception: unknown, host: ArgumentsHost): void {
    if (exception instanceof PayloadTooLargeException) {
      const maxBytes = resolveProfilePictureMaxBytes();
      super.catch(
        new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          `Profile picture must not exceed ${maxBytes} bytes`,
          [
            {
              field: 'file',
              code: 'VALIDATION_ERROR',
              message: `Maximum allowed file size is ${maxBytes} bytes`,
            },
          ],
        ),
        host,
      );
      return;
    }

    super.catch(exception, host);
  }
}

@ApiTags('Users')
@ApiBearerAuth()
@Controller('v1/users')
@UseFilters(ProfilePictureExceptionFilter)
export class UsersMeProfileController {
  private readonly logger = new Logger(UsersMeProfileController.name);

  constructor(private readonly usersService: UsersService) {}

  private resolveCorrelationId(
    rawHeader: string | string[] | undefined,
    res: Response,
  ): string {
    const candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
    const correlationId = trimmed.length > 0 ? trimmed : randomUUID();
    res.setHeader('X-Correlation-ID', correlationId);
    return correlationId;
  }

  @Patch('me/profile-picture')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: {
        fileSize: resolveProfilePictureMaxBytes() + 1,
        files: 1,
      },
    }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary: 'Upload or replace authenticated user profile picture',
    description:
      'Accepts a single JPEG, PNG, WebP, GIF, TIFF, or AVIF image (max 5 MB) in multipart form field "file", strips EXIF metadata, flattens transparency, converts to JPEG, uploads to object storage, and updates the authenticated user profile.',
  })
  @ApiHeader({
    name: 'X-Correlation-ID',
    required: false,
    description: 'Optional request correlation identifier',
  })
  @ApiBody({
    required: true,
    schema: {
      type: 'object',
      required: ['file'],
      properties: {
        file: {
          type: 'string',
          format: 'binary',
          description: 'Image file (JPEG, PNG, or WebP, max 5 MB)',
        },
      },
    },
  })
  @ApiResponse({
    status: 200,
    description: 'Profile picture updated successfully',
    type: UpdateProfilePictureResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Missing, empty, oversized (>5 MB), multiple files, unsupported, or corrupted image file',
  })
  @ApiResponse({
    status: 401,
    description: 'Missing, invalid, expired, or revoked access token',
  })
  @ApiResponse({ status: 404, description: 'User not found' })
  @ApiResponse({ status: 409, description: 'Account is not ACTIVE' })
  @ApiResponse({
    status: 503,
    description: 'Auth or object storage dependency unavailable',
  })
  async updateMyProfilePicture(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Headers('x-correlation-id') rawCorrelationId?: string | string[],
  ) {
    const correlationId = this.resolveCorrelationId(rawCorrelationId, res);
    const validatedImage = await validateAndSanitizeProfileImage(file);
    return this.usersService.updateProfilePicture(
      req.user!.sub,
      validatedImage,
      correlationId,
    );
  }

  @Get('me/profile-picture/:filename')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary: 'Retrieve authenticated user profile picture by filename',
    description:
      'Validates filename syntax and ownership against the authenticated user profile_picture_key, then streams the image payload from object storage with safe response headers.',
  })
  @ApiParam({
    name: 'filename',
    type: String,
    description:
      'Stored profile picture filename matching the authenticated user profilePictureName',
    example: 'avatar.webp',
  })
  @ApiHeader({
    name: 'X-Correlation-ID',
    required: false,
    description: 'Optional request correlation identifier',
  })
  @ApiProduces('image/jpeg', 'image/png', 'image/webp')
  @ApiResponse({
    status: 200,
    description: 'Profile picture image binary stream',
    schema: { type: 'string', format: 'binary' },
  })
  @ApiResponse({ status: 400, description: 'Invalid filename' })
  @ApiResponse({
    status: 401,
    description: 'Missing, invalid, expired, or revoked access token',
  })
  @ApiResponse({
    status: 404,
    description: 'Profile picture not found or not owned by caller',
  })
  @ApiResponse({
    status: 503,
    description: 'Auth or object storage dependency unavailable',
  })
  async getMyProfilePicture(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @Param('filename') filename: string,
    @Headers('x-correlation-id') rawCorrelationId?: string | string[],
  ): Promise<void> {
    const correlationId = this.resolveCorrelationId(rawCorrelationId, res);
    const object = await this.usersService.getProfilePictureStream(
      req.user!.sub,
      filename,
      correlationId,
    );

    const stream = object.body;
    res.setHeader('Content-Type', object.contentType);
    if (object.contentLength !== undefined) {
      res.setHeader('Content-Length', String(object.contentLength));
    }
    if (object.etag) {
      res.setHeader('ETag', `"${object.etag}"`);
    }
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const cleanup = () => {
      if (!stream.destroyed) {
        stream.destroy();
      }
    };
    res.once('close', cleanup);

    stream.once('error', (streamError) => {
      const safeErrName =
        streamError instanceof Error ? streamError.name : 'StreamError';
      this.logger.error(
        `[correlationId=${correlationId}] Profile picture stream error for user=${req.user!.sub} error=${safeErrName}`,
      );
      cleanup();
      if (!res.headersSent) {
        res.status(HttpStatus.SERVICE_UNAVAILABLE).json({
          status: 'failed',
          message: 'Profile picture storage service is unavailable',
          error: {
            code: 'STORAGE_UNAVAILABLE',
            details: [],
            correlationId,
          },
        });
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });

    stream.pipe(res);
  }

  @Delete('me/profile-picture')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @ResponseMessage('Profile picture deleted successfully')
  @ApiOperation({
    summary: 'Delete authenticated user profile picture',
    description:
      'Idempotently deletes the authenticated user profile picture from object storage and clears profile picture metadata in PostgreSQL.',
  })
  @ApiHeader({
    name: 'X-Correlation-ID',
    required: false,
    description: 'Optional request correlation identifier',
  })
  @ApiResponse({
    status: 200,
    description: 'Profile picture deleted successfully (or already absent)',
  })
  @ApiResponse({
    status: 401,
    description: 'Missing, invalid, expired, or revoked access token',
  })
  @ApiResponse({ status: 404, description: 'User not found' })
  @ApiResponse({
    status: 500,
    description: 'Failed to clear profile picture metadata',
  })
  @ApiResponse({
    status: 503,
    description: 'Auth or object storage dependency unavailable',
  })
  async deleteMyProfilePicture(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
    @Headers('x-correlation-id') rawCorrelationId?: string | string[],
  ) {
    const correlationId = this.resolveCorrelationId(rawCorrelationId, res);
    return this.usersService.deleteMyProfilePicture(
      req.user!.sub,
      correlationId,
    );
  }
}
