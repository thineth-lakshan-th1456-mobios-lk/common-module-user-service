import { HttpStatus } from '@nestjs/common';

export interface ResponseMessageMeta {
  statusCode: number;
  code: string;
  message: string;
}

export const RESPONSE_MESSAGES = {
  OPERATION_SUCCESS: {
    statusCode: HttpStatus.OK,
    code: 'OPERATION_SUCCESS',
    message: 'Operation completed successfully',
  },
  RESOURCE_CREATED: {
    statusCode: HttpStatus.CREATED,
    code: 'RESOURCE_CREATED',
    message: 'Resource created successfully',
  },
  RESOURCE_FETCHED: {
    statusCode: HttpStatus.OK,
    code: 'RESOURCE_FETCHED',
    message: 'Data retrieved successfully',
  },
  HEALTH_OK: {
    statusCode: HttpStatus.OK,
    code: 'HEALTH_OK',
    message: 'Service is healthy',
  },
  VALIDATION_ERROR: {
    statusCode: HttpStatus.BAD_REQUEST,
    code: 'VALIDATION_ERROR',
    message: 'Request validation failed.',
  },
  UNAUTHORIZED: {
    statusCode: HttpStatus.UNAUTHORIZED,
    code: 'UNAUTHORIZED',
    message: 'Authentication required',
  },
  FORBIDDEN: {
    statusCode: HttpStatus.FORBIDDEN,
    code: 'FORBIDDEN',
    message: 'You do not have permission to perform this action',
  },
  RESOURCE_NOT_FOUND: {
    statusCode: HttpStatus.NOT_FOUND,
    code: 'RESOURCE_NOT_FOUND',
    message: 'Requested resource was not found',
  },
  INTERNAL_SERVER_ERROR: {
    statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
    code: 'INTERNAL_SERVER_ERROR',
    message: 'An unexpected internal error occurred.',
  },
} as const satisfies Record<string, ResponseMessageMeta>;
