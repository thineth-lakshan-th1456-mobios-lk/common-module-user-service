import {
  CallHandler,
  ExecutionContext,
  HttpStatus,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { RESPONSE_MESSAGES } from '../constants/response-messages';
import { RESPONSE_MESSAGE_KEY } from '../decorators/response-message.decorator';
import { SKIP_RESPONSE_ENVELOPE_KEY } from '../decorators/skip-response-envelope.decorator';

export interface PaginatedPayload<T = unknown> {
  data: T;
  pagination?: Record<string, unknown>;
  meta?: Record<string, unknown>;
}

function isPaginatedPayload(value: unknown): value is PaginatedPayload {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    'data' in (value as Record<string, unknown>) &&
    ('pagination' in (value as Record<string, unknown>) ||
      'meta' in (value as Record<string, unknown>))
  );
}

@Injectable()
export class ResponseEnvelopeInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const skip = this.reflector.getAllAndOverride<boolean>(
      SKIP_RESPONSE_ENVELOPE_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (skip) {
      return next.handle();
    }

    const res = context.switchToHttp().getResponse<Response>();
    const customMessage = this.reflector.getAllAndOverride<string>(
      RESPONSE_MESSAGE_KEY,
      [context.getHandler(), context.getClass()],
    );
    const message =
      customMessage || RESPONSE_MESSAGES.OPERATION_SUCCESS.message;

    return next.handle().pipe(
      map((payload: unknown) => {
        if (res.statusCode === HttpStatus.NO_CONTENT || payload === undefined) {
          return payload;
        }

        if (
          payload &&
          typeof payload === 'object' &&
          'status' in (payload as Record<string, unknown>) &&
          ((payload as Record<string, unknown>).status === 'success' ||
            (payload as Record<string, unknown>).status === 'failed') &&
          'data' in (payload as Record<string, unknown>)
        ) {
          return payload;
        }

        if (isPaginatedPayload(payload)) {
          return {
            status: 'success' as const,
            message,
            data: payload.data,
            ...(payload.pagination !== undefined
              ? { pagination: payload.pagination }
              : {}),
            ...(payload.meta !== undefined ? { meta: payload.meta } : {}),
          };
        }

        return {
          status: 'success' as const,
          message,
          data: payload,
        };
      }),
    );
  }
}
