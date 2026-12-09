import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiHeader,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { randomUUID } from 'crypto';
import type { Response } from 'express';
import { RequirePermissions } from '../common/decorators/require-permissions.decorator';
import { ResponseMessage } from '../common/decorators/response-message.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../common/guards/permissions.guard';
import { ApiExceptionFilter } from '../common/filters/api-exception.filter';
import {
  ALLOWED_SORT_FIELDS,
  UserSearchBodyDto,
  UserSearchResponseDto,
} from '../dto/search-users.dto';
import {
  ParsedSearchBody,
  ParsedSearchQuery,
  ParseUserSearchBodyPipe,
  ParseUserSearchQueryPipe,
} from '../common/pipes/user-search.pipes';
import { UsersService } from '../services/users.service';

@ApiTags('Users')
@ApiBearerAuth()
@Controller('v1/users')
@UseFilters(ApiExceptionFilter)
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class UsersSearchController {
  constructor(private readonly usersService: UsersService) {}

  /**
   * Paginated, filtered, and sorted user search endpoint.
   * Requires Bearer JWT verified via JWKS + introspection and user.read permission.
   */
  @Post('search')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('user.read')
  @ResponseMessage('Users retrieved successfully')
  @ApiOperation({
    summary: 'Search and paginate user profiles',
    description:
      'Retrieves a paginated list of users. Pagination and sorting use URL query parameters; keyword/email search, structured filters, and field selection use the JSON request body. Requires user.read permission.',
  })
  @ApiHeader({
    name: 'X-Correlation-ID',
    required: false,
    description:
      'Optional request correlation identifier propagated across services and logs (UUID generated automatically if omitted)',
  })
  @ApiQuery({ name: '_page', required: false, type: Number, example: 1 })
  @ApiQuery({ name: '_count', required: false, type: Number, example: 20 })
  @ApiQuery({ name: '_total', required: false, enum: ['accurate', 'none'] })
  @ApiQuery({
    name: '_sort',
    required: false,
    type: String,
    description: `Comma-separated fields (max 3), prefix '-' for DESC. Allowed: ${ALLOWED_SORT_FIELDS.join(', ')}`,
    example: '-createdAt',
  })
  @ApiBody({ type: UserSearchBodyDto, required: false })
  @ApiResponse({
    status: 200,
    description: 'Users retrieved successfully',
    type: UserSearchResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Invalid query parameter, filter, sort field, field selection, or pagination depth exceeded',
  })
  @ApiResponse({
    status: 401,
    description: 'Missing, invalid, expired, or revoked JWT',
  })
  @ApiResponse({
    status: 403,
    description: 'Caller lacks user.read permission',
  })
  @ApiResponse({
    status: 503,
    description: 'Auth service JWKS or introspection dependency unavailable',
  })
  async search(
    @Headers('x-correlation-id')
    rawCorrelationId: string | string[] | undefined,
    @Query(ParseUserSearchQueryPipe) query: ParsedSearchQuery,
    @Body(ParseUserSearchBodyPipe) body: ParsedSearchBody,
    @Res({ passthrough: true }) res: Response,
  ) {
    const candidate = Array.isArray(rawCorrelationId)
      ? rawCorrelationId[0]
      : rawCorrelationId;
    const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
    const correlationId = trimmed.length > 0 ? trimmed : randomUUID();

    res.setHeader('X-Correlation-ID', correlationId);
    return this.usersService.searchUsers(query, body, correlationId);
  }
}
