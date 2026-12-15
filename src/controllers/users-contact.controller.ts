import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ResponseMessage } from '../common/decorators/response-message.decorator';
import { ApiExceptionFilter } from '../common/filters/api-exception.filter';
import {
  AuthenticatedRequest,
  JwtAuthGuard,
} from '../common/guards/jwt-auth.guard';
import {
  RequestEmailChangeDto,
  RequestMobileChangeDto,
  VerifyContactChangeOtpDto,
} from '../dto/contact-change.dto';
import { ContactChangeService } from '../services/contact-change.service';

@ApiTags('Users Contact')
@ApiBearerAuth()
@Controller('v1/users/me')
@UseGuards(JwtAuthGuard)
@UseFilters(ApiExceptionFilter)
export class UsersContactController {
  constructor(private readonly contactChangeService: ContactChangeService) {}

  @Post('email')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Email change OTP sent successfully')
  @ApiOperation({
    summary: 'Request an authenticated email change with OTP verification',
  })
  @ApiResponse({
    status: 200,
    description: 'OTP issued to pending email; active email remains unchanged',
  })
  @ApiResponse({ status: 400, description: 'Invalid email address' })
  @ApiResponse({
    status: 401,
    description: 'Missing, invalid, or revoked token',
  })
  @ApiResponse({
    status: 409,
    description: 'Email already in use or matches current active email',
  })
  @ApiResponse({ status: 429, description: 'OTP resend cooldown active' })
  async requestEmailChange(
    @Req() req: AuthenticatedRequest,
    @Body() body: RequestEmailChangeDto,
  ) {
    return this.contactChangeService.requestEmailChange(
      req.user!.sub,
      body.email,
      this.extractCorrelationId(req),
    );
  }

  @Post('email/verify')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Email updated and verified successfully')
  @ApiOperation({
    summary: 'Verify email change OTP and update active email atomically',
  })
  @ApiResponse({
    status: 200,
    description: 'Active email updated and outbox sync event queued',
  })
  @ApiResponse({ status: 400, description: 'Invalid or expired OTP' })
  @ApiResponse({
    status: 401,
    description: 'Missing, invalid, or revoked token',
  })
  @ApiResponse({ status: 404, description: 'No pending email change request' })
  @ApiResponse({ status: 409, description: 'Email claimed by another account' })
  @ApiResponse({ status: 429, description: 'Maximum OTP attempts exceeded' })
  async verifyEmailChange(
    @Req() req: AuthenticatedRequest,
    @Body() body: VerifyContactChangeOtpDto,
  ) {
    return this.contactChangeService.verifyEmailChange(
      req.user!.sub,
      body.otp,
      this.extractCorrelationId(req),
    );
  }

  @Post('mobile')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Mobile number change OTP sent successfully')
  @ApiOperation({
    summary:
      'Request an authenticated mobile number change with OTP verification',
  })
  @ApiResponse({
    status: 200,
    description:
      'OTP issued to pending mobile number; active mobile number remains unchanged',
  })
  @ApiResponse({ status: 400, description: 'Invalid E.164 mobile number' })
  @ApiResponse({
    status: 401,
    description: 'Missing, invalid, or revoked token',
  })
  @ApiResponse({
    status: 409,
    description:
      'Mobile number already in use or matches current active mobile number',
  })
  @ApiResponse({ status: 429, description: 'OTP resend cooldown active' })
  async requestMobileChange(
    @Req() req: AuthenticatedRequest,
    @Body() body: RequestMobileChangeDto,
  ) {
    return this.contactChangeService.requestMobileChange(
      req.user!.sub,
      body.mobileNumber,
      this.extractCorrelationId(req),
    );
  }

  @Post('mobile/verify')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Mobile number updated and verified successfully')
  @ApiOperation({
    summary:
      'Verify mobile change OTP and update active mobile number atomically',
  })
  @ApiResponse({
    status: 200,
    description: 'Active mobile number updated and outbox sync event queued',
  })
  @ApiResponse({ status: 400, description: 'Invalid or expired OTP' })
  @ApiResponse({
    status: 401,
    description: 'Missing, invalid, or revoked token',
  })
  @ApiResponse({ status: 404, description: 'No pending mobile change request' })
  @ApiResponse({
    status: 409,
    description: 'Mobile number claimed by another account',
  })
  @ApiResponse({ status: 429, description: 'Maximum OTP attempts exceeded' })
  async verifyMobileChange(
    @Req() req: AuthenticatedRequest,
    @Body() body: VerifyContactChangeOtpDto,
  ) {
    return this.contactChangeService.verifyMobileChange(
      req.user!.sub,
      body.otp,
      this.extractCorrelationId(req),
    );
  }

  private extractCorrelationId(req: AuthenticatedRequest): string {
    const raw = req.headers?.['x-correlation-id'];
    if (Array.isArray(raw)) {
      return raw[0]?.trim() || 'none';
    }
    return typeof raw === 'string' && raw.trim() ? raw.trim() : 'none';
  }
}
