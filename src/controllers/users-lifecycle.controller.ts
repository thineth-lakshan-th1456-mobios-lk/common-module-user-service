import {
  Body,
  Controller,
  Delete,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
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
import { AllowReactivationToken } from '../common/decorators/allow-reactivation-token.decorator';
import {
  AuthenticatedRequest,
  JwtAuthGuard,
} from '../common/guards/jwt-auth.guard';
import { ApiExceptionFilter } from '../common/filters/api-exception.filter';
import {
  AccountLifecycleActionDto,
  AccountLifecycleInitiatedResponseDto,
} from '../dto/account-lifecycle.dto';
import { UsersLifecycleService } from '../services/users-lifecycle.service';

@ApiTags('User Account Lifecycle')
@Controller('v1/users')
@UseFilters(ApiExceptionFilter)
export class UsersLifecycleController {
  constructor(private readonly lifecycleService: UsersLifecycleService) {}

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

  @Post(':userId/deactivate')
  @HttpCode(HttpStatus.ACCEPTED)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Initiate account deactivation Saga',
    description:
      'Marks profile pending deactivation and initiates the Auth Service deactivation Saga. Caller must own the account or hold user.deactivate permission.',
  })
  @ApiParam({ name: 'userId', type: String, format: 'uuid' })
  @ApiHeader({
    name: 'X-Correlation-ID',
    required: false,
    description: 'Optional request correlation identifier',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      'Optional idempotency key scoped by (initiated_by, user_id, Idempotency-Key)',
  })
  @ApiBody({ type: AccountLifecycleActionDto, required: false })
  @ApiResponse({
    status: 202,
    description: 'Account deactivation Saga initiated',
    type: AccountLifecycleInitiatedResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Invalid UUID or request payload' })
  @ApiResponse({ status: 401, description: 'Missing, invalid, or revoked JWT' })
  @ApiResponse({ status: 403, description: 'Forbidden (not owner or admin)' })
  @ApiResponse({ status: 404, description: 'User not found' })
  @ApiResponse({
    status: 409,
    description: 'Invalid state or idempotency conflict',
  })
  @ApiResponse({ status: 503, description: 'Auth dependency unavailable' })
  async deactivateAccount(
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
    @Headers('x-correlation-id') rawCorrelationId?: string | string[],
    @Headers('idempotency-key') idempotencyKey?: string | string[],
    @Body() body?: AccountLifecycleActionDto,
  ) {
    const correlationId = this.resolveCorrelationId(rawCorrelationId, res);
    return this.lifecycleService.initiateDeactivation({
      userId,
      principal: req.user!,
      correlationId,
      idempotencyKeyHeader: idempotencyKey,
      reasonCode: body?.reasonCode,
    });
  }

  @Post(':userId/reactivate')
  @HttpCode(HttpStatus.ACCEPTED)
  @UseGuards(JwtAuthGuard)
  @AllowReactivationToken()
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Initiate account reactivation Saga',
    description:
      'Restores an eligible DEACTIVATED account back to ACTIVE across User Service and Auth Service. Accepts either a single-use reactivation token issued by POST /auth/reactivation-token for the account owner or an active admin JWT with user.reactivate permission. Never restores permanently deleted accounts or old revoked tokens.',
  })
  @ApiParam({ name: 'userId', type: String, format: 'uuid' })
  @ApiHeader({
    name: 'X-Correlation-ID',
    required: false,
    description: 'Optional request correlation identifier',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      'Optional idempotency key scoped by (initiated_by, user_id, Idempotency-Key)',
  })
  @ApiBody({ type: AccountLifecycleActionDto, required: false })
  @ApiResponse({
    status: 202,
    description: 'Account reactivation Saga initiated',
    type: AccountLifecycleInitiatedResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Invalid UUID or request payload' })
  @ApiResponse({
    status: 401,
    description: 'Missing, invalid, consumed, or revoked JWT',
  })
  @ApiResponse({
    status: 403,
    description: 'Forbidden (not authorized owner or missing user.reactivate)',
  })
  @ApiResponse({ status: 404, description: 'User not found' })
  @ApiResponse({
    status: 409,
    description:
      'Account already active, deleted, or conflicting operation in progress',
  })
  @ApiResponse({ status: 503, description: 'Auth dependency unavailable' })
  async reactivateAccount(
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
    @Headers('x-correlation-id') rawCorrelationId?: string | string[],
    @Headers('idempotency-key') idempotencyKey?: string | string[],
    @Body() body?: AccountLifecycleActionDto,
  ) {
    const correlationId = this.resolveCorrelationId(rawCorrelationId, res);
    return this.lifecycleService.initiateReactivation({
      userId,
      principal: req.user!,
      correlationId,
      idempotencyKeyHeader: idempotencyKey,
      reasonCode: body?.reasonCode,
    });
  }

  @Delete(':userId')
  @HttpCode(HttpStatus.ACCEPTED)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Initiate account deletion Saga',
    description:
      'Executes soft_delete or two-phase hard_delete according to ACCOUNT_DELETE_POLICY. Caller must own the account or hold user.delete permission.',
  })
  @ApiParam({ name: 'userId', type: String, format: 'uuid' })
  @ApiHeader({
    name: 'X-Correlation-ID',
    required: false,
    description: 'Optional request correlation identifier',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      'Optional idempotency key scoped by (initiated_by, user_id, Idempotency-Key)',
  })
  @ApiBody({ type: AccountLifecycleActionDto, required: false })
  @ApiResponse({
    status: 202,
    description: 'Account deletion Saga initiated',
    type: AccountLifecycleInitiatedResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Invalid UUID or request payload' })
  @ApiResponse({ status: 401, description: 'Missing, invalid, or revoked JWT' })
  @ApiResponse({ status: 403, description: 'Forbidden (not owner or admin)' })
  @ApiResponse({ status: 404, description: 'User not found' })
  @ApiResponse({
    status: 409,
    description: 'Invalid state or idempotency conflict',
  })
  @ApiResponse({ status: 503, description: 'Auth dependency unavailable' })
  async deleteAccount(
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
    @Headers('x-correlation-id') rawCorrelationId?: string | string[],
    @Headers('idempotency-key') idempotencyKey?: string | string[],
    @Body() body?: AccountLifecycleActionDto,
  ) {
    const correlationId = this.resolveCorrelationId(rawCorrelationId, res);
    return this.lifecycleService.initiateDeletion({
      userId,
      principal: req.user!,
      correlationId,
      idempotencyKeyHeader: idempotencyKey,
      reasonCode: body?.reasonCode,
    });
  }
}
