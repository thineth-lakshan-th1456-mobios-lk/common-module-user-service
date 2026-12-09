import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { Request, Response } from 'express';
import {
  ApiErrorDetail,
  ApiErrorException,
} from '../errors/api-error.exception';

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(ApiExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();

    const rawCorrelation = req.headers['x-correlation-id'];
    const correlationId =
      typeof rawCorrelation === 'string' && rawCorrelation.trim().length > 0
        ? rawCorrelation.trim()
        : randomUUID();

    res.setHeader('X-Correlation-ID', correlationId);

    if (exception instanceof ApiErrorException) {
      const status = exception.getStatus();
      res.status(status).json({
        status: 'failed',
        message: exception.message,
        error: {
          code: exception.code,
          details: exception.details,
          correlationId,
        },
      });
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse() as
        | string
        | {
            message?: string | string[];
            code?: string;
            error?: string | { code?: string; details?: ApiErrorDetail[] };
            details?: ApiErrorDetail[];
          };

      const code = this.resolveHttpErrorCode(status, body);
      const message = this.resolveMessage(status, body);
      const details = this.resolveDetails(body);

      res.status(status).json({
        status: 'failed',
        message,
        error: {
          code,
          details,
          correlationId,
        },
      });
      return;
    }

    const errMessage =
      exception instanceof Error ? exception.message : String(exception);
    this.logger.error(
      `[correlationId=${correlationId}] Unhandled error: ${errMessage}`,
    );

    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      status: 'failed',
      message: 'An unexpected internal error occurred.',
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        details: [],
        correlationId,
      },
    });
  }

  private resolveHttpErrorCode(
    status: number,
    body: string | Record<string, unknown>,
  ): string {
    if (typeof body === 'object' && body !== null) {
      if (typeof body.code === 'string') return body.code;
      const nested = body.error as Record<string, unknown> | undefined;
      if (
        nested &&
        typeof nested === 'object' &&
        typeof nested.code === 'string'
      ) {
        return nested.code;
      }
    }
    switch (status) {
      case HttpStatus.BAD_REQUEST:
        return 'VALIDATION_ERROR';
      case HttpStatus.UNAUTHORIZED:
        return 'AUTH_TOKEN_INVALID';
      case HttpStatus.FORBIDDEN:
        return 'AUTH_FORBIDDEN';
      case HttpStatus.SERVICE_UNAVAILABLE:
        return 'DEPENDENCY_UNAVAILABLE';
      default:
        return 'INTERNAL_SERVER_ERROR';
    }
  }

  private resolveMessage(
    status: number,
    body: string | { message?: string | string[] },
  ): string {
    if (typeof body === 'string') return body;
    if (Array.isArray(body?.message)) {
      return body.message[0] || 'Request validation failed.';
    }
    if (typeof body?.message === 'string') return body.message;
    return status >= 500
      ? 'An unexpected internal error occurred.'
      : 'Request failed.';
  }

  private resolveDetails(
    body:
      | string
      | {
          details?: ApiErrorDetail[];
          error?: string | { details?: ApiErrorDetail[] };
          message?: string | string[];
        },
  ): ApiErrorDetail[] {
    if (typeof body !== 'object' || body === null) return [];
    if (Array.isArray(body.details)) return body.details;
    if (
      body.error &&
      typeof body.error === 'object' &&
      Array.isArray(body.error.details)
    ) {
      return body.error.details;
    }
    if (Array.isArray(body.message)) {
      return body.message.map((msg) => ({
        code: 'VALIDATION_ERROR',
        message: msg,
      }));
    }
    return [];
  }
}
