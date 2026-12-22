import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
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
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { randomUUID } from 'crypto';
import type { Response } from 'express';
import { RequirePermissions } from '../common/decorators/require-permissions.decorator';
import { AdminOrInternalGuard } from '../common/guards/admin-or-internal.guard';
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
import { UpdateMyProfileDto } from '../dto/update-my-profile.dto';
import { UserProfileResponseDto } from '../dto/user-profile.dto';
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

  @Get('me')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @ResponseMessage('User profile retrieved successfully')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get authenticated user profile',
    description:
      'Returns the profile of the authenticated user resolved exclusively from the verified JWT sub claim. Soft-deleted users return 404 USER_NOT_FOUND.',
  })
  @ApiHeader({
    name: 'X-Correlation-ID',
    required: false,
    description: 'Optional request correlation identifier',
  })
  @ApiResponse({
    status: 200,
    description: 'User profile retrieved successfully',
    type: UserProfileResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing, invalid, expired, or revoked access token',
  })
  @ApiResponse({ status: 404, description: 'User not found' })
  @ApiResponse({
    status: 503,
    description: 'Auth JWKS or introspection dependency unavailable',
  })
  async getMe(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
    @Headers('x-correlation-id') rawCorrelationId?: string | string[],
  ) {
    this.resolveCorrelationId(rawCorrelationId, res);
    return this.usersService.getProfileDetails(req.user!.sub, {
      excludeDeleted: true,
    });
  }

  @Patch('me')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @ResponseMessage('User profile updated successfully')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Update authenticated user profile',
    description:
      'Partially updates the authenticated user own general profile fields (name, gender, dob, mobileNumber) resolved from the verified JWT sub claim. Forbidden/immutable fields (email, phone, status, profile_picture_*) are rejected with 400.',
  })
  @ApiHeader({
    name: 'X-Correlation-ID',
    required: false,
    description: 'Optional request correlation identifier',
  })
  @ApiBody({ type: UpdateMyProfileDto })
  @ApiResponse({
    status: 200,
    description: 'User profile updated successfully',
    type: UserProfileResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid field value, empty body, or forbidden/unknown field',
  })
  @ApiResponse({
    status: 401,
    description: 'Missing, invalid, expired, or revoked access token',
  })
  @ApiResponse({ status: 404, description: 'User not found' })
  @ApiResponse({ status: 409, description: 'Account is not ACTIVE' })
  @ApiResponse({
    status: 503,
    description: 'Auth JWKS or introspection dependency unavailable',
  })
  async updateMyProfile(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
    @Body() body: UpdateMyProfileDto,
    @Headers('x-correlation-id') rawCorrelationId?: string | string[],
  ) {
    const correlationId = this.resolveCorrelationId(rawCorrelationId, res);
    return this.usersService.updateMyProfile(
      req.user!.sub,
      body,
      correlationId,
    );
  }

  @Get(':userId')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AdminOrInternalGuard)
  @RequirePermissions('user.read')
  @ResponseMessage('User profile retrieved successfully')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get user profile by ID (Admin or internal service)',
    description:
      'Retrieves a user profile by UUID. Accepts either an active admin JWT with user.read permission or a valid internal x-service-token header. Soft-deleted users are returned with status DELETED; hard-deleted users return 404.',
  })
  @ApiParam({ name: 'userId', type: String, format: 'uuid' })
  @ApiHeader({
    name: 'X-Correlation-ID',
    required: false,
    description: 'Optional request correlation identifier',
  })
  @ApiHeader({
    name: 'x-service-token',
    required: false,
    description: 'Internal service-to-service shared token',
  })
  @ApiResponse({
    status: 200,
    description: 'User profile retrieved successfully',
    type: UserProfileResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Invalid UUID format' })
  @ApiResponse({
    status: 401,
    description:
      'Missing, invalid, expired, or revoked JWT, or invalid x-service-token',
  })
  @ApiResponse({
    status: 403,
    description: 'Forbidden (missing user.read permission)',
  })
  @ApiResponse({ status: 404, description: 'User not found' })
  @ApiResponse({
    status: 503,
    description: 'Auth dependency or internal token configuration unavailable',
  })
  async getUserById(
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Res({ passthrough: true }) res: Response,
    @Headers('x-correlation-id') rawCorrelationId?: string | string[],
  ) {
    this.resolveCorrelationId(rawCorrelationId, res);
    return this.usersService.getProfileDetails(userId, {
      excludeDeleted: false,
    });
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
