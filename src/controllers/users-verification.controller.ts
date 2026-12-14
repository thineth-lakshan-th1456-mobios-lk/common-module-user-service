import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiHeader,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { randomUUID } from 'crypto';
import type { Response } from 'express';
import { ResponseMessage } from '../common/decorators/response-message.decorator';
import { ApiExceptionFilter } from '../common/filters/api-exception.filter';
import {
  AuthenticatedRequest,
  JwtAuthGuard,
} from '../common/guards/jwt-auth.guard';
import {
  ResendVerificationDto,
  VerificationStatusDataDto,
  VerifyEmailDto,
  VerifyMobileDto,
} from '../dto/account-verification.dto';
import { AccountVerificationService } from '../services/account-verification.service';

@ApiTags('User Verification')
@ApiBearerAuth()
@Controller('v1/users/me')
@UseFilters(ApiExceptionFilter)
@UseGuards(JwtAuthGuard)
export class UsersVerificationController {
  constructor(
    private readonly verificationService: AccountVerificationService,
  ) {}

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

  @Get('verification-status')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Verification status retrieved successfully')
  @ApiOperation({
    summary: 'Get authenticated user account verification status',
  })
  @ApiHeader({
    name: 'X-Correlation-ID',
    required: false,
    description: 'Optional request correlation identifier',
  })
  @ApiResponse({
    status: 200,
    description: 'Verification status retrieved',
    type: VerificationStatusDataDto,
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'User not found' })
  async getVerificationStatus(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
    @Headers('x-correlation-id') rawCorrelationId?: string | string[],
  ) {
    this.resolveCorrelationId(rawCorrelationId, res);
    return this.verificationService.getVerificationStatus(req.user!.sub);
  }

  @Post('verification/email')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Email verified successfully')
  @ApiOperation({
    summary: 'Verify authenticated user email using 6-digit OTP',
  })
  @ApiHeader({
    name: 'X-Correlation-ID',
    required: false,
    description: 'Optional request correlation identifier',
  })
  @ApiBody({ type: VerifyEmailDto })
  @ApiResponse({
    status: 200,
    description: 'Email verified',
    type: VerificationStatusDataDto,
  })
  @ApiResponse({ status: 400, description: 'Invalid or expired OTP' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({
    status: 409,
    description: 'Email already verified or invalid state',
  })
  @ApiResponse({
    status: 429,
    description: 'Maximum verification attempts exceeded',
  })
  async verifyEmail(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
    @Body() body: VerifyEmailDto,
    @Headers('x-correlation-id') rawCorrelationId?: string | string[],
  ) {
    const correlationId = this.resolveCorrelationId(rawCorrelationId, res);
    return this.verificationService.verifyEmail(
      req.user!.sub,
      body.otp,
      correlationId,
    );
  }

  @Post('verification/mobile')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Mobile number verified successfully')
  @ApiOperation({
    summary: 'Verify authenticated user mobile number using 6-digit OTP',
  })
  @ApiHeader({
    name: 'X-Correlation-ID',
    required: false,
    description: 'Optional request correlation identifier',
  })
  @ApiBody({ type: VerifyMobileDto })
  @ApiResponse({
    status: 200,
    description: 'Mobile number verified',
    type: VerificationStatusDataDto,
  })
  @ApiResponse({ status: 400, description: 'Invalid or expired OTP' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({
    status: 409,
    description: 'Mobile already verified or invalid state',
  })
  @ApiResponse({
    status: 429,
    description: 'Maximum verification attempts exceeded',
  })
  async verifyMobile(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
    @Body() body: VerifyMobileDto,
    @Headers('x-correlation-id') rawCorrelationId?: string | string[],
  ) {
    const correlationId = this.resolveCorrelationId(rawCorrelationId, res);
    return this.verificationService.verifyMobile(
      req.user!.sub,
      body.otp,
      correlationId,
    );
  }

  @Post('verification/resend')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Verification code dispatched successfully')
  @ApiOperation({
    summary: 'Resend email verification token or mobile OTP',
  })
  @ApiHeader({
    name: 'X-Correlation-ID',
    required: false,
    description: 'Optional request correlation identifier',
  })
  @ApiBody({ type: ResendVerificationDto })
  @ApiResponse({ status: 200, description: 'Verification code resent' })
  @ApiResponse({
    status: 400,
    description: 'Channel not enabled or missing destination',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({
    status: 409,
    description: 'Channel already verified or verification disabled',
  })
  @ApiResponse({
    status: 429,
    description: 'Resend cooldown or maximum attempts exceeded',
  })
  async resendVerification(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
    @Body() body: ResendVerificationDto,
    @Headers('x-correlation-id') rawCorrelationId?: string | string[],
  ) {
    const correlationId = this.resolveCorrelationId(rawCorrelationId, res);
    return this.verificationService.resendVerification(
      req.user!.sub,
      body.channel,
      correlationId,
    );
  }
}
