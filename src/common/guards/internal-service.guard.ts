import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import type { Request } from 'express';
import { ApiErrorException } from '../errors/api-error.exception';

@Injectable()
export class InternalServiceGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const expectedToken = process.env.INTROSPECTION_SERVICE_TOKEN?.trim();
    if (!expectedToken) {
      throw new ApiErrorException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'DEPENDENCY_UNAVAILABLE',
        'Internal service authentication is not configured',
      );
    }

    const request = context.switchToHttp().getRequest<Request>();
    const headerVal = request.headers['x-service-token'];
    const providedToken = Array.isArray(headerVal) ? headerVal[0] : headerVal;

    if (!providedToken || typeof providedToken !== 'string') {
      throw new ApiErrorException(
        HttpStatus.UNAUTHORIZED,
        'AUTH_TOKEN_MISSING',
        'Missing x-service-token header',
      );
    }

    const expectedBuf = Buffer.from(expectedToken, 'utf8');
    const providedBuf = Buffer.from(providedToken.trim(), 'utf8');

    if (
      expectedBuf.length !== providedBuf.length ||
      !timingSafeEqual(expectedBuf, providedBuf)
    ) {
      throw new ApiErrorException(
        HttpStatus.UNAUTHORIZED,
        'AUTH_TOKEN_INVALID',
        'Invalid service token',
      );
    }

    return true;
  }
}
