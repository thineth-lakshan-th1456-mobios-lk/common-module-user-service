import { HttpStatus, Injectable, PipeTransform } from '@nestjs/common';
import { isEmail, isISO8601 } from 'class-validator';
import { ApiErrorException } from '../errors/api-error.exception';
import {
  ALLOWED_FILTER_FIELDS,
  ALLOWED_QUERY_PARAMS,
  ALLOWED_RESPONSE_FIELDS,
  ALLOWED_SORT_FIELDS,
  ALLOWED_STATUS_VALUES,
  ResponseField,
  SortField,
  TotalMode,
  UserStatus,
} from '../../dto/search-users.dto';

export interface SortSpec {
  field: SortField;
  direction: 'ASC' | 'DESC';
}

export interface ParsedSearchQuery {
  page: number;
  count: number;
  totalMode: TotalMode;
  sort: SortSpec[];
}

export interface ParsedTextFilter {
  startsWith?: string;
  exact?: string;
  contains?: string;
}

export interface ParsedEmailFilter {
  exact?: string;
  contains?: string;
}

export interface ParsedDateFilter {
  from?: string;
  to?: string;
  eq?: string;
}

export interface ParsedSearchBody {
  search?: {
    name?: string;
    email?: string;
  };
  filters?: {
    status?: UserStatus[];
    name?: ParsedTextFilter;
    email?: ParsedEmailFilter;
    createdAt?: ParsedDateFilter;
    updatedAt?: ParsedDateFilter;
    deletedAt?: { isMissing: boolean };
  };
  fields: ResponseField[];
}

const MAX_PAGINATION_DEPTH = 10_000;
const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 20;
const MAX_SORT_FIELDS = 3;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

@Injectable()
export class ParseUserSearchQueryPipe implements PipeTransform<
  Record<string, unknown>,
  ParsedSearchQuery
> {
  transform(raw: Record<string, unknown>): ParsedSearchQuery {
    const query = isPlainObject(raw) ? raw : {};

    for (const key of Object.keys(query)) {
      if (!(ALLOWED_QUERY_PARAMS as readonly string[]).includes(key)) {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'UNKNOWN_QUERY_PARAMETER',
          `Unknown query parameter: "${key}"`,
          [
            {
              field: key,
              code: 'UNKNOWN_QUERY_PARAMETER',
              message: `Allowed query parameters: ${ALLOWED_QUERY_PARAMS.join(', ')}`,
            },
          ],
        );
      }
    }

    const page = this.parsePositiveInt(query._page, '_page', 1);
    const requestedCount = this.parsePositiveInt(
      query._count,
      '_count',
      DEFAULT_PAGE_SIZE,
    );
    const count = Math.min(requestedCount, MAX_PAGE_SIZE);

    if (page * count > MAX_PAGINATION_DEPTH) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'PAGINATION_LIMIT_EXCEEDED',
        'Requested offset depth exceeds maximum of 10,000 rows; narrow filters or use cursor pagination.',
        [
          {
            field: '_page',
            code: 'PAGINATION_LIMIT_EXCEEDED',
            message: `_page * _count (${page * count}) exceeds 10000`,
          },
        ],
      );
    }

    const totalMode = this.parseTotalMode(query._total);
    const sort = this.parseSort(query._sort);

    return { page, count, totalMode, sort };
  }

  private parsePositiveInt(
    value: unknown,
    field: string,
    defaultValue: number,
  ): number {
    if (value === undefined) {
      return defaultValue;
    }
    if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value.trim())) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        `Query parameter "${field}" must be a positive integer`,
        [
          {
            field,
            code: 'VALIDATION_ERROR',
            message: `${field} must be a positive integer`,
          },
        ],
      );
    }
    const parsed = Number(value.trim());
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        `Query parameter "${field}" is out of valid range`,
        [{ field, code: 'VALIDATION_ERROR', message: `${field} out of range` }],
      );
    }
    return parsed;
  }

  private parseTotalMode(value: unknown): TotalMode {
    if (value === undefined) {
      return 'accurate';
    }
    if (value === 'accurate' || value === 'none') {
      return value;
    }
    throw new ApiErrorException(
      HttpStatus.BAD_REQUEST,
      'VALIDATION_ERROR',
      'Query parameter "_total" must be either "accurate" or "none"',
      [
        {
          field: '_total',
          code: 'VALIDATION_ERROR',
          message: 'Allowed values: accurate, none',
        },
      ],
    );
  }

  private parseSort(value: unknown): SortSpec[] {
    if (value === undefined) {
      return [
        { field: 'createdAt', direction: 'DESC' },
        { field: 'id', direction: 'ASC' },
      ];
    }

    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'INVALID_SORT_FIELD',
        'Sort parameter "_sort" cannot be empty',
        [
          {
            field: '_sort',
            code: 'INVALID_SORT_FIELD',
            message: `Allowed sort fields: ${ALLOWED_SORT_FIELDS.join(', ')}`,
          },
        ],
      );
    }

    const tokens = value.split(',').map((t) => t.trim());
    if (tokens.length > MAX_SORT_FIELDS) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'INVALID_SORT_FIELD',
        `At most ${MAX_SORT_FIELDS} sort fields are allowed`,
        [
          {
            field: '_sort',
            code: 'INVALID_SORT_FIELD',
            message: `Maximum ${MAX_SORT_FIELDS} fields. Allowed sort fields: ${ALLOWED_SORT_FIELDS.join(', ')}`,
          },
        ],
      );
    }

    const specs: SortSpec[] = [];
    const seen = new Set<SortField>();

    for (const token of tokens) {
      if (!token) {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'INVALID_SORT_FIELD',
          'Empty sort token in "_sort"',
          [
            {
              field: '_sort',
              code: 'INVALID_SORT_FIELD',
              message: `Allowed sort fields: ${ALLOWED_SORT_FIELDS.join(', ')}`,
            },
          ],
        );
      }

      const direction: 'ASC' | 'DESC' = token.startsWith('-') ? 'DESC' : 'ASC';
      const fieldName = (
        token.startsWith('-') ? token.slice(1) : token
      ) as SortField;

      if (
        !(ALLOWED_SORT_FIELDS as readonly string[]).includes(fieldName) ||
        seen.has(fieldName)
      ) {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'INVALID_SORT_FIELD',
          `Invalid or duplicate sort field "${fieldName}"`,
          [
            {
              field: '_sort',
              code: 'INVALID_SORT_FIELD',
              message: `Allowed sort fields: ${ALLOWED_SORT_FIELDS.join(', ')}`,
            },
          ],
        );
      }

      seen.add(fieldName);
      specs.push({ field: fieldName, direction });
    }

    if (!seen.has('id')) {
      specs.push({ field: 'id', direction: 'ASC' });
    }

    return specs;
  }
}

@Injectable()
export class ParseUserSearchBodyPipe implements PipeTransform<
  unknown,
  ParsedSearchBody
> {
  transform(raw: unknown): ParsedSearchBody {
    const body = raw === undefined ? {} : raw;
    if (!isPlainObject(body)) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Request body must be a JSON object',
      );
    }

    const allowedTopKeys = new Set(['search', 'filters', 'fields']);
    for (const key of Object.keys(body)) {
      if (!allowedTopKeys.has(key)) {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          `Unsupported request body property: "${key}"`,
          [
            {
              field: key,
              code: 'VALIDATION_ERROR',
              message: `Property "${key}" is not allowed`,
            },
          ],
        );
      }
    }

    const result: ParsedSearchBody = {
      fields: this.parseFields(body.fields),
    };

    if (body.search !== undefined) {
      result.search = this.parseSearch(body.search);
    }

    if (body.filters !== undefined) {
      result.filters = this.parseFilters(body.filters);
    }

    return result;
  }

  private parseFields(rawFields: unknown): ResponseField[] {
    if (rawFields === undefined) {
      return [...ALLOWED_RESPONSE_FIELDS];
    }

    if (!Array.isArray(rawFields) || rawFields.length === 0) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'INVALID_FIELD',
        'Property "fields" must be a non-empty array of allowed field names',
        [
          {
            field: 'fields',
            code: 'INVALID_FIELD',
            message: `Allowed fields: ${ALLOWED_RESPONSE_FIELDS.join(', ')}`,
          },
        ],
      );
    }

    const deduped: ResponseField[] = [];
    const seen = new Set<ResponseField>();

    for (const item of rawFields) {
      if (
        typeof item !== 'string' ||
        !(ALLOWED_RESPONSE_FIELDS as readonly string[]).includes(item)
      ) {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'INVALID_FIELD',
          `Invalid response field: "${String(item)}"`,
          [
            {
              field: 'fields',
              code: 'INVALID_FIELD',
              message: `Allowed fields: ${ALLOWED_RESPONSE_FIELDS.join(', ')}`,
            },
          ],
        );
      }
      const typed = item as ResponseField;
      if (!seen.has(typed)) {
        seen.add(typed);
        deduped.push(typed);
      }
    }

    return deduped;
  }

  private parseSearch(rawSearch: unknown): ParsedSearchBody['search'] {
    if (!isPlainObject(rawSearch) || Object.keys(rawSearch).length === 0) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Property "search" must be a non-empty object',
        [
          {
            field: 'search',
            code: 'VALIDATION_ERROR',
            message: 'search cannot be empty',
          },
        ],
      );
    }

    for (const key of Object.keys(rawSearch)) {
      if (key !== 'name' && key !== 'email') {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          `Unsupported search field: "${key}"`,
          [
            {
              field: `search.${key}`,
              code: 'VALIDATION_ERROR',
              message: 'Allowed search fields: name, email',
            },
          ],
        );
      }
    }

    const parsed: ParsedSearchBody['search'] = {};

    if (rawSearch.name !== undefined) {
      if (typeof rawSearch.name !== 'string') {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'search.name must be a string',
          [
            {
              field: 'search.name',
              code: 'VALIDATION_ERROR',
              message: 'Must be a string',
            },
          ],
        );
      }
      const trimmed = rawSearch.name.trim();
      if (trimmed.length === 0 || trimmed.length > 100) {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'search.name must be between 1 and 100 characters',
          [
            {
              field: 'search.name',
              code: 'VALIDATION_ERROR',
              message: 'Length must be between 1 and 100 characters',
            },
          ],
        );
      }
      parsed.name = trimmed;
    }

    if (rawSearch.email !== undefined) {
      if (typeof rawSearch.email !== 'string') {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'search.email must be a string',
          [
            {
              field: 'search.email',
              code: 'VALIDATION_ERROR',
              message: 'Must be a string',
            },
          ],
        );
      }
      const normalized = rawSearch.email.trim().toLowerCase();
      if (
        normalized.length === 0 ||
        normalized.length > 254 ||
        !isEmail(normalized)
      ) {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'search.email must be a valid email address (max 254 characters)',
          [
            {
              field: 'search.email',
              code: 'VALIDATION_ERROR',
              message: 'Invalid email format',
            },
          ],
        );
      }
      parsed.email = normalized;
    }

    return parsed;
  }

  private parseFilters(
    rawFilters: unknown,
  ): NonNullable<ParsedSearchBody['filters']> {
    if (!isPlainObject(rawFilters) || Object.keys(rawFilters).length === 0) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Property "filters" must be a non-empty object',
        [
          {
            field: 'filters',
            code: 'VALIDATION_ERROR',
            message: 'filters cannot be empty',
          },
        ],
      );
    }

    for (const key of Object.keys(rawFilters)) {
      if (!(ALLOWED_FILTER_FIELDS as readonly string[]).includes(key)) {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'INVALID_FILTER_FIELD',
          `Unsupported filter field: "${key}"`,
          [
            {
              field: `filters.${key}`,
              code: 'INVALID_FILTER_FIELD',
              message: `Allowed filter fields: ${ALLOWED_FILTER_FIELDS.join(', ')}`,
            },
          ],
        );
      }
    }

    const parsed: NonNullable<ParsedSearchBody['filters']> = {};

    if (rawFilters.status !== undefined) {
      parsed.status = this.parseStatusFilter(rawFilters.status);
    }

    if (rawFilters.name !== undefined) {
      parsed.name = this.parseTextFilter(rawFilters.name, 'filters.name', [
        'startsWith',
        'exact',
        'contains',
      ]);
    }

    if (rawFilters.email !== undefined) {
      parsed.email = this.parseEmailFilter(rawFilters.email);
    }

    if (rawFilters.createdAt !== undefined) {
      parsed.createdAt = this.parseDateFilter(
        rawFilters.createdAt,
        'filters.createdAt',
      );
    }

    if (rawFilters.updatedAt !== undefined) {
      parsed.updatedAt = this.parseDateFilter(
        rawFilters.updatedAt,
        'filters.updatedAt',
      );
    }

    if (rawFilters.deletedAt !== undefined) {
      parsed.deletedAt = this.parseDeletedAtFilter(rawFilters.deletedAt);
    }

    return parsed;
  }

  private parseStatusFilter(value: unknown): UserStatus[] {
    if (isPlainObject(value)) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'INVALID_FILTER_OPERATOR',
        'filters.status accepts a status string or array of status strings',
        [
          {
            field: 'filters.status',
            code: 'INVALID_FILTER_OPERATOR',
            message: 'Object operators are not supported for status',
          },
        ],
      );
    }

    const list = Array.isArray(value) ? value : [value];
    if (list.length === 0) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'filters.status array cannot be empty',
        [
          {
            field: 'filters.status',
            code: 'VALIDATION_ERROR',
            message: 'Cannot be empty',
          },
        ],
      );
    }

    const statuses: UserStatus[] = [];
    for (const item of list) {
      if (
        typeof item !== 'string' ||
        !(ALLOWED_STATUS_VALUES as readonly string[]).includes(item)
      ) {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          `Invalid status value: "${String(item)}"`,
          [
            {
              field: 'filters.status',
              code: 'VALIDATION_ERROR',
              message: `Allowed values: ${ALLOWED_STATUS_VALUES.join(', ')}`,
            },
          ],
        );
      }
      if (!statuses.includes(item as UserStatus)) {
        statuses.push(item as UserStatus);
      }
    }
    return statuses;
  }

  private parseTextFilter(
    value: unknown,
    fieldPath: string,
    allowedOps: readonly ('startsWith' | 'exact' | 'contains')[],
  ): ParsedTextFilter {
    if (!isPlainObject(value) || Object.keys(value).length === 0) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        `${fieldPath} must be a non-empty filter object`,
        [
          {
            field: fieldPath,
            code: 'VALIDATION_ERROR',
            message: 'Must be a non-empty object',
          },
        ],
      );
    }

    const out: ParsedTextFilter = {};
    for (const op of Object.keys(value)) {
      if (!(allowedOps as readonly string[]).includes(op)) {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'INVALID_FILTER_OPERATOR',
          `Unsupported operator "${op}" on ${fieldPath}`,
          [
            {
              field: `${fieldPath}.${op}`,
              code: 'INVALID_FILTER_OPERATOR',
              message: `Allowed operators: ${allowedOps.join(', ')}`,
            },
          ],
        );
      }
      const raw = value[op];
      if (typeof raw !== 'string') {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          `${fieldPath}.${op} must be a string`,
          [
            {
              field: `${fieldPath}.${op}`,
              code: 'VALIDATION_ERROR',
              message: 'Must be a string',
            },
          ],
        );
      }
      const trimmed = raw.trim();
      if (trimmed.length === 0 || trimmed.length > 100) {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          `${fieldPath}.${op} must be between 1 and 100 characters`,
          [
            {
              field: `${fieldPath}.${op}`,
              code: 'VALIDATION_ERROR',
              message: 'Length must be between 1 and 100 characters',
            },
          ],
        );
      }
      out[op as keyof ParsedTextFilter] = trimmed;
    }

    return out;
  }

  private parseEmailFilter(value: unknown): ParsedEmailFilter {
    if (!isPlainObject(value) || Object.keys(value).length === 0) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'filters.email must be a non-empty filter object',
        [
          {
            field: 'filters.email',
            code: 'VALIDATION_ERROR',
            message: 'Must be a non-empty object',
          },
        ],
      );
    }

    const allowedOps = ['exact', 'contains'];
    const out: ParsedEmailFilter = {};

    for (const op of Object.keys(value)) {
      if (!allowedOps.includes(op)) {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'INVALID_FILTER_OPERATOR',
          `Unsupported operator "${op}" on filters.email`,
          [
            {
              field: `filters.email.${op}`,
              code: 'INVALID_FILTER_OPERATOR',
              message: 'Allowed operators: exact, contains',
            },
          ],
        );
      }

      const raw = value[op];
      if (typeof raw !== 'string') {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          `filters.email.${op} must be a string`,
          [
            {
              field: `filters.email.${op}`,
              code: 'VALIDATION_ERROR',
              message: 'Must be a string',
            },
          ],
        );
      }

      const normalized = raw.trim().toLowerCase();
      if (normalized.length === 0 || normalized.length > 254) {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          `filters.email.${op} must be between 1 and 254 characters`,
          [
            {
              field: `filters.email.${op}`,
              code: 'VALIDATION_ERROR',
              message: 'Length must be between 1 and 254 characters',
            },
          ],
        );
      }

      if (op === 'exact' && !isEmail(normalized)) {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'filters.email.exact must be a valid email address',
          [
            {
              field: 'filters.email.exact',
              code: 'VALIDATION_ERROR',
              message: 'Invalid email format',
            },
          ],
        );
      }

      out[op as keyof ParsedEmailFilter] = normalized;
    }

    return out;
  }

  private parseDateFilter(value: unknown, fieldPath: string): ParsedDateFilter {
    if (!isPlainObject(value) || Object.keys(value).length === 0) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        `${fieldPath} must be a non-empty date filter object`,
        [
          {
            field: fieldPath,
            code: 'VALIDATION_ERROR',
            message: 'Must be a non-empty object',
          },
        ],
      );
    }

    const allowedOps = ['from', 'to', 'eq'];
    const out: ParsedDateFilter = {};

    for (const op of Object.keys(value)) {
      if (!allowedOps.includes(op)) {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'INVALID_FILTER_OPERATOR',
          `Unsupported operator "${op}" on ${fieldPath}`,
          [
            {
              field: `${fieldPath}.${op}`,
              code: 'INVALID_FILTER_OPERATOR',
              message: 'Allowed operators: from, to, eq',
            },
          ],
        );
      }

      const raw = value[op];
      if (
        typeof raw !== 'string' ||
        !isISO8601(raw, { strict: true }) ||
        Number.isNaN(Date.parse(raw))
      ) {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          `${fieldPath}.${op} must be a valid ISO 8601 date-time string`,
          [
            {
              field: `${fieldPath}.${op}`,
              code: 'VALIDATION_ERROR',
              message: 'Invalid ISO 8601 date-time',
            },
          ],
        );
      }

      out[op as keyof ParsedDateFilter] = new Date(raw).toISOString();
    }

    if (
      out.eq !== undefined &&
      (out.from !== undefined || out.to !== undefined)
    ) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        `${fieldPath}.eq cannot be combined with from/to`,
        [
          {
            field: fieldPath,
            code: 'VALIDATION_ERROR',
            message: 'eq cannot be combined with from/to',
          },
        ],
      );
    }

    if (
      out.from !== undefined &&
      out.to !== undefined &&
      Date.parse(out.from) > Date.parse(out.to)
    ) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        `${fieldPath}.from must be less than or equal to ${fieldPath}.to`,
        [
          {
            field: fieldPath,
            code: 'VALIDATION_ERROR',
            message: 'from must be <= to',
          },
        ],
      );
    }

    return out;
  }

  private parseDeletedAtFilter(value: unknown): { isMissing: boolean } {
    if (!isPlainObject(value) || Object.keys(value).length === 0) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'filters.deletedAt must be a non-empty object',
        [
          {
            field: 'filters.deletedAt',
            code: 'VALIDATION_ERROR',
            message: 'Must be a non-empty object',
          },
        ],
      );
    }

    for (const op of Object.keys(value)) {
      if (op !== 'isMissing') {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'INVALID_FILTER_OPERATOR',
          `Unsupported operator "${op}" on filters.deletedAt`,
          [
            {
              field: `filters.deletedAt.${op}`,
              code: 'INVALID_FILTER_OPERATOR',
              message: 'Allowed operator: isMissing',
            },
          ],
        );
      }
    }

    if (typeof value.isMissing !== 'boolean') {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'filters.deletedAt.isMissing must be a boolean',
        [
          {
            field: 'filters.deletedAt.isMissing',
            code: 'VALIDATION_ERROR',
            message: 'Must be true or false',
          },
        ],
      );
    }

    return { isMissing: value.isMissing };
  }
}
