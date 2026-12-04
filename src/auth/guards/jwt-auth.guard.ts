import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
  Optional,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import { ApiErrorException } from '../../common/errors/api-error.exception';
import { ALLOW_REACTIVATION_TOKEN_KEY } from '../decorators/allow-reactivation-token.decorator';
import { IntrospectionService } from '../introspection.service';
import { JwksService } from '../jwks.service';

export interface AuthenticatedPrincipal {
  sub: string;
  email?: string;
  jti: string;
  permissions: string[];
  tokenUse?: 'access' | 'reactivation';
  scope?: string;
  provider?: string;
  emailVerified?: boolean;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthenticatedPrincipal;
}

interface DecodedJwt {
  header?: {
    alg?: unknown;
    kid?: unknown;
  };
}

@Injectable()
export class JwtAuthGuard implements CanActivate {
  private readonly issuer = process.env.JWT_ISSUER || 'auth-service';
  private readonly audience = process.env.JWT_AUDIENCE || 'rabbitmq-app';

  constructor(
    private readonly jwtService: JwtService,
    private readonly jwksService: JwksService,
    private readonly introspectionService: IntrospectionService,
    @Optional() private readonly reflector?: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const rawCorrelation = request.headers['x-correlation-id'];
    const correlationId =
      typeof rawCorrelation === 'string' && rawCorrelation.trim().length > 0
        ? rawCorrelation.trim()
        : undefined;

    const authHeader = request.headers.authorization;
    if (typeof authHeader !== 'string' || authHeader.trim().length === 0) {
      throw new ApiErrorException(
        HttpStatus.UNAUTHORIZED,
        'AUTH_TOKEN_MISSING',
        'Missing Authorization Bearer token',
      );
    }

    if (!/^bearer\s+/i.test(authHeader)) {
      throw new ApiErrorException(
        HttpStatus.UNAUTHORIZED,
        'AUTH_TOKEN_INVALID',
        'Authorization header must use Bearer scheme',
      );
    }

    const token = authHeader.replace(/^bearer\s+/i, '').trim();
    if (!token) {
      throw new ApiErrorException(
        HttpStatus.UNAUTHORIZED,
        'AUTH_TOKEN_MISSING',
        'Empty Bearer token',
      );
    }

    const decoded = this.jwtService.decode(token, {
      complete: true,
    }) as DecodedJwt | null;

    if (
      !decoded?.header ||
      decoded.header.alg !== 'RS256' ||
      typeof decoded.header.kid !== 'string' ||
      decoded.header.kid.trim().length === 0
    ) {
      throw new ApiErrorException(
        HttpStatus.UNAUTHORIZED,
        'AUTH_TOKEN_INVALID',
        'Invalid JWT header or signing key identifier',
      );
    }

    const publicKey = await this.jwksService.getPublicKey(
      decoded.header.kid,
      correlationId,
    );
    if (!publicKey) {
      throw new ApiErrorException(
        HttpStatus.UNAUTHORIZED,
        'AUTH_TOKEN_INVALID',
        'Unknown JWT signing key',
      );
    }

    let verified: Record<string, unknown>;
    try {
      verified = await this.jwtService.verifyAsync<Record<string, unknown>>(
        token,
        {
          publicKey,
          algorithms: ['RS256'],
          issuer: this.issuer,
          audience: this.audience,
        },
      );
    } catch (error) {
      const isExpired =
        error instanceof Error && error.name === 'TokenExpiredError';
      throw new ApiErrorException(
        HttpStatus.UNAUTHORIZED,
        isExpired ? 'AUTH_TOKEN_EXPIRED' : 'AUTH_TOKEN_INVALID',
        isExpired ? 'Access token has expired' : 'Invalid access token',
      );
    }

    if (
      typeof verified.sub !== 'string' ||
      verified.sub.trim().length === 0 ||
      typeof verified.jti !== 'string' ||
      verified.jti.trim().length === 0 ||
      typeof verified.iat !== 'number' ||
      typeof verified.exp !== 'number'
    ) {
      throw new ApiErrorException(
        HttpStatus.UNAUTHORIZED,
        'AUTH_TOKEN_INVALID',
        'Access token missing required claims',
      );
    }

    const allowReactivationToken = Boolean(
      this.reflector?.getAllAndOverride<boolean>(ALLOW_REACTIVATION_TOKEN_KEY, [
        context.getHandler(),
        context.getClass(),
      ]),
    );

    const claimTokenUse =
      verified.token_use === 'reactivation' ? 'reactivation' : 'access';

    if (
      verified.token_use !== undefined &&
      verified.token_use !== 'access' &&
      verified.token_use !== 'reactivation'
    ) {
      throw new ApiErrorException(
        HttpStatus.UNAUTHORIZED,
        'AUTH_TOKEN_INVALID',
        'Unsupported token_use claim',
      );
    }

    if (
      claimTokenUse === 'reactivation' &&
      (!allowReactivationToken || verified.scope !== 'account:reactivate')
    ) {
      throw new ApiErrorException(
        HttpStatus.UNAUTHORIZED,
        'AUTH_TOKEN_INVALID',
        'Reactivation token cannot be used on this endpoint',
      );
    }

    const introspection = await this.introspectionService.introspect(
      token,
      correlationId,
    );
    if (!introspection.active) {
      throw new ApiErrorException(
        HttpStatus.UNAUTHORIZED,
        'AUTH_TOKEN_REVOKED',
        'Access token has been revoked or is no longer active',
      );
    }

    const effectiveTokenUse = introspection.tokenUse ?? claimTokenUse;
    if (
      effectiveTokenUse === 'reactivation' &&
      (!allowReactivationToken ||
        (introspection.scope ?? verified.scope) !== 'account:reactivate')
    ) {
      throw new ApiErrorException(
        HttpStatus.UNAUTHORIZED,
        'AUTH_TOKEN_INVALID',
        'Reactivation token cannot be used on this endpoint',
      );
    }

    const claimPermissions = Array.isArray(verified.permissions)
      ? verified.permissions.filter((p): p is string => typeof p === 'string')
      : [];

    request.user = {
      sub: introspection.sub || verified.sub,
      email:
        introspection.email ??
        (typeof verified.email === 'string' ? verified.email : undefined),
      jti: verified.jti,
      permissions:
        effectiveTokenUse === 'reactivation'
          ? []
          : (introspection.permissions ?? claimPermissions),
      tokenUse: effectiveTokenUse,
      scope:
        introspection.scope ??
        (typeof verified.scope === 'string' ? verified.scope : undefined),
      provider:
        introspection.provider ??
        (typeof verified.provider === 'string' ? verified.provider : undefined),
      emailVerified:
        introspection.emailVerified ??
        (typeof verified.email_verified === 'boolean'
          ? verified.email_verified
          : undefined),
    };

    return true;
  }
}
