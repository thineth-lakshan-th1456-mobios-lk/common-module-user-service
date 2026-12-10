import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Query,
  UseFilters,
} from '@nestjs/common';
import {
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsUUID } from 'class-validator';
import { ResponseMessage } from '../common/decorators/response-message.decorator';
import { ApiErrorException } from '../common/errors/api-error.exception';
import { ApiExceptionFilter } from '../common/filters/api-exception.filter';
import {
  ALLOWED_VERIFICATION_CHANNELS,
  VerificationChannel,
} from '../config/account-verification.config';
import {
  DevVerificationDeliveryAdapter,
  isDevOtpCaptureEnabled,
} from './dev-verification-delivery.adapter';

export class DevGetVerificationOtpQueryDto {
  @IsUUID()
  userId!: string;

  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsOptional()
  @IsIn(ALLOWED_VERIFICATION_CHANNELS)
  channel?: VerificationChannel;
}

@ApiTags('Dev Verification Testing (Non-Production Only)')
@Controller('v1/dev/verification-otp')
@UseFilters(ApiExceptionFilter)
export class DevVerificationOtpController {
  constructor(private readonly devAdapter: DevVerificationDeliveryAdapter) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Development verification OTP retrieved successfully')
  @ApiOperation({
    summary:
      'Retrieve in-memory captured verification OTP (development/test only; disabled in production)',
  })
  @ApiQuery({ name: 'userId', required: true, type: String })
  @ApiQuery({
    name: 'channel',
    required: false,
    enum: ALLOWED_VERIFICATION_CHANNELS,
  })
  @ApiResponse({ status: 200, description: 'Captured OTP retrieved' })
  @ApiResponse({
    status: 404,
    description: 'OTP not found or dev capture disabled',
  })
  getCapturedOtp(@Query() query: DevGetVerificationOtpQueryDto) {
    if (!isDevOtpCaptureEnabled()) {
      throw new ApiErrorException(
        HttpStatus.NOT_FOUND,
        'DEV_OTP_CAPTURE_DISABLED',
        'Development OTP capture is disabled',
      );
    }

    if (query.channel) {
      const record = this.devAdapter.getCapturedOtp(
        query.userId,
        query.channel,
      );
      if (!record) {
        throw new ApiErrorException(
          HttpStatus.NOT_FOUND,
          'DEV_OTP_NOT_FOUND',
          `No captured ${query.channel} OTP found for user ${query.userId}`,
        );
      }
      return record;
    }

    const records = this.devAdapter.getCapturedOtpsForUser(query.userId);
    if (!records.email && !records.mobile) {
      throw new ApiErrorException(
        HttpStatus.NOT_FOUND,
        'DEV_OTP_NOT_FOUND',
        `No captured OTPs found for user ${query.userId}`,
      );
    }

    return records;
  }
}
