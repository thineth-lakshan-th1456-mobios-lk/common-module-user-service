import {
  Body,
  Controller,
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
import {
  AuthenticatedRequest,
  JwtAuthGuard,
} from '../common/guards/jwt-auth.guard';
import { ResponseMessage } from '../common/decorators/response-message.decorator';
import { ApiExceptionFilter } from '../common/filters/api-exception.filter';
import {
  CompleteProfileDto,
  CompleteProfileResponseDto,
} from '../dto/complete-profile.dto';
import { UsersService } from '../services/users.service';

@ApiTags('User Profile')
@Controller('v1/users')
@UseFilters(ApiExceptionFilter)
export class UsersProfileController {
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

  @Post('profile/complete')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @ResponseMessage('Profile completed successfully')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Complete authenticated user profile',
    description:
      'Completes missing onboarding profile details (gender, dob, email, mobile_number) for the authenticated user identified by the verified JWT sub claim.',
  })
  @ApiHeader({
    name: 'X-Correlation-ID',
    required: false,
    description: 'Optional request correlation identifier',
  })
  @ApiBody({ type: CompleteProfileDto })
  @ApiResponse({
    status: 200,
    description: 'Profile completed successfully',
    type: CompleteProfileResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Invalid request payload' })
  @ApiResponse({
    status: 401,
    description: 'Missing, invalid, expired, or revoked access token',
  })
  @ApiResponse({
    status: 403,
    description: 'Account is not an eligible verified social OAuth account',
  })
  @ApiResponse({ status: 404, description: 'User not found' })
  @ApiResponse({
    status: 409,
    description:
      'Profile already completed, account not ACTIVE, email change verification required, or duplicate email / mobile_number',
  })
  @ApiResponse({
    status: 503,
    description: 'Auth JWKS or introspection dependency unavailable',
  })
  async completeProfile(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
    @Body() body: CompleteProfileDto,
    @Headers('x-correlation-id') rawCorrelationId?: string | string[],
  ) {
    const correlationId = this.resolveCorrelationId(rawCorrelationId, res);
    return this.usersService.completeProfile(req.user!, body, correlationId);
  }
}
