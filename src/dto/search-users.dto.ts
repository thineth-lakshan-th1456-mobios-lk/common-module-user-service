import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export const ALLOWED_QUERY_PARAMS = [
  '_page',
  '_count',
  '_total',
  '_sort',
] as const;
export const ALLOWED_SORT_FIELDS = [
  'id',
  'name',
  'createdAt',
  'status',
] as const;
export const ALLOWED_RESPONSE_FIELDS = [
  'id',
  'name',
  'email',
  'status',
  'createdAt',
  'updatedAt',
] as const;
export const ALLOWED_STATUS_VALUES = [
  'ACTIVE',
  'PENDING',
  'SUSPENDED',
  'PENDING_DEACTIVATION',
  'DEACTIVATED',
  'PENDING_DELETION',
  'PENDING_REACTIVATION',
  'DELETED',
] as const;
export const ALLOWED_FILTER_FIELDS = [
  'status',
  'name',
  'email',
  'createdAt',
  'updatedAt',
  'deletedAt',
] as const;

export type SortField = (typeof ALLOWED_SORT_FIELDS)[number];
export type ResponseField = (typeof ALLOWED_RESPONSE_FIELDS)[number];
export type UserStatus = (typeof ALLOWED_STATUS_VALUES)[number];
export type TotalMode = 'accurate' | 'none';

export class UserSearchTermsDto {
  @ApiPropertyOptional({
    description:
      'Case-insensitive partial match on user display name (PERSONAL)',
    maxLength: 100,
    example: 'John',
  })
  name?: string;

  @ApiPropertyOptional({
    description: 'Exact normalized match on user email (PERSONAL)',
    maxLength: 254,
    example: 'john@example.com',
  })
  email?: string;
}

export class UserSearchTextFilterDto {
  @ApiPropertyOptional({
    description: 'Case-insensitive prefix match',
    maxLength: 100,
  })
  startsWith?: string;

  @ApiPropertyOptional({
    description: 'Case-insensitive exact match',
    maxLength: 100,
  })
  exact?: string;

  @ApiPropertyOptional({
    description: 'Case-insensitive substring match',
    maxLength: 100,
  })
  contains?: string;
}

export class UserSearchEmailFilterDto {
  @ApiPropertyOptional({
    description: 'Exact normalized email match',
    maxLength: 254,
  })
  exact?: string;

  @ApiPropertyOptional({
    description: 'Case-insensitive email substring match',
    maxLength: 254,
  })
  contains?: string;
}

export class UserSearchDateFilterDto {
  @ApiPropertyOptional({
    description: 'Inclusive lower bound (ISO 8601 UTC)',
    example: '2026-01-01T00:00:00Z',
  })
  from?: string;

  @ApiPropertyOptional({
    description: 'Inclusive upper bound (ISO 8601 UTC)',
    example: '2026-02-01T00:00:00Z',
  })
  to?: string;

  @ApiPropertyOptional({ description: 'Exact timestamp match (ISO 8601 UTC)' })
  eq?: string;
}

export class UserSearchDeletedFilterDto {
  @ApiProperty({
    description: 'true = deleted_at IS NULL, false = deleted_at IS NOT NULL',
  })
  isMissing!: boolean;
}

export class UserSearchFiltersDto {
  @ApiPropertyOptional({
    description:
      'Filter by user status (single value or array combined with OR)',
    enum: ALLOWED_STATUS_VALUES,
    isArray: true,
    example: ['ACTIVE', 'PENDING'],
  })
  status?: UserStatus | UserStatus[];

  @ApiPropertyOptional({ type: UserSearchTextFilterDto })
  name?: UserSearchTextFilterDto;

  @ApiPropertyOptional({ type: UserSearchEmailFilterDto })
  email?: UserSearchEmailFilterDto;

  @ApiPropertyOptional({ type: UserSearchDateFilterDto })
  createdAt?: UserSearchDateFilterDto;

  @ApiPropertyOptional({ type: UserSearchDateFilterDto })
  updatedAt?: UserSearchDateFilterDto;

  @ApiPropertyOptional({ type: UserSearchDeletedFilterDto })
  deletedAt?: UserSearchDeletedFilterDto;
}

export class UserSearchBodyDto {
  @ApiPropertyOptional({ type: UserSearchTermsDto })
  search?: UserSearchTermsDto;

  @ApiPropertyOptional({ type: UserSearchFiltersDto })
  filters?: UserSearchFiltersDto;

  @ApiPropertyOptional({
    description: 'Response fields to include (PERSONAL fields: name, email)',
    enum: ALLOWED_RESPONSE_FIELDS,
    isArray: true,
    example: ['id', 'name', 'email', 'status', 'createdAt'],
  })
  fields?: ResponseField[];
}

export class UserSearchItemDto {
  @ApiPropertyOptional({
    description: 'INTERNAL UUID',
    example: '550e8400-e29b-41d4-a716-446655440000',
  })
  id?: string;

  @ApiPropertyOptional({
    description: 'PERSONAL display name',
    example: 'John Doe',
  })
  name?: string;

  @ApiPropertyOptional({
    description: 'PERSONAL email address',
    example: 'john@example.com',
  })
  email?: string;

  @ApiPropertyOptional({
    description: 'INTERNAL account status',
    enum: ALLOWED_STATUS_VALUES,
  })
  status?: UserStatus;

  @ApiPropertyOptional({
    description: 'INTERNAL creation timestamp (ISO 8601 UTC)',
  })
  createdAt?: string;

  @ApiPropertyOptional({
    description: 'INTERNAL update timestamp (ISO 8601 UTC)',
  })
  updatedAt?: string;
}

export class PaginationMetaDto {
  @ApiProperty({ example: 1 })
  page!: number;

  @ApiProperty({ example: 20 })
  count!: number;

  @ApiPropertyOptional({ example: 245 })
  total?: number;

  @ApiPropertyOptional({ example: 13 })
  pages?: number;
}

export class UserSearchResponseDto {
  @ApiProperty({ example: true })
  success!: boolean;

  @ApiProperty({ example: 'Users retrieved successfully' })
  message!: string;

  @ApiProperty({ type: [UserSearchItemDto] })
  data!: UserSearchItemDto[];

  @ApiProperty({ type: PaginationMetaDto })
  pagination!: PaginationMetaDto;
}
