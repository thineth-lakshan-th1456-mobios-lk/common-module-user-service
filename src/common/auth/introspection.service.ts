import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ApiErrorException } from '../errors/api-error.exception';

export interface IntrospectionResult {
  active: boolean;
  sub?: string;
  email?: string;
  permissions?: string[];
  jti?: string;
  tokenUse?: 'access' | 'reactivation';
  scope?: string;
  provider?: string;
  emailVerified?: boolean;
}

@Injectable()
export class IntrospectionService {
  private readonly logger = new Logger(IntrospectionService.name);
  private readonly introspectionUrl: string;
  private readonly consumeReactivationUrl: string;
  private readonly timeoutMs: number;

  constructor() {
    const authBaseUrl = (
      process.env.AUTH_SERVICE_BASE_URL || 'http://localhost:3001'
    ).replace(/\/+$/, '');
    this.introspectionUrl =
      process.env.AUTH_INTROSPECTION_URL?.trim() ||
      `${authBaseUrl}/v1/auth/tokens/introspect`;
    this.consumeReactivationUrl = `${authBaseUrl}/auth/reactivation-token/consume`;
    this.timeoutMs = Number(process.env.INTROSPECTION_TIMEOUT_MS) || 3_000;
  }

  /**
   * Checks token revocation and fetches current permissions from auth-service.
   * Fails closed with 503 DEPENDENCY_UNAVAILABLE on any communication or config failure.
   */
  async introspect(
    token: string,
    correlationId?: string,
  ): Promise<IntrospectionResult> {
    const serviceToken = process.env.INTROSPECTION_SERVICE_TOKEN?.trim();
    if (!serviceToken) {
      this.logger.error(
        `[correlationId=${correlationId ?? 'none'}] INTROSPECTION_SERVICE_TOKEN is not configured`,
      );
      throw new ApiErrorException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'DEPENDENCY_UNAVAILABLE',
        'Authentication introspection is not configured',
      );
    }

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-service-token': serviceToken,
      };
      if (correlationId) {
        headers['x-correlation-id'] = correlationId;
      }

      const response = await fetch(this.introspectionUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ token }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        throw new Error(`Introspection HTTP ${response.status}`);
      }

      const payload = (await response.json()) as Partial<IntrospectionResult>;
      if (typeof payload?.active !== 'boolean') {
        throw new Error('Malformed introspection response');
      }

      return {
        active: payload.active,
        sub: typeof payload.sub === 'string' ? payload.sub : undefined,
        email: typeof payload.email === 'string' ? payload.email : undefined,
        permissions: Array.isArray(payload.permissions)
          ? payload.permissions.filter(
              (p): p is string => typeof p === 'string',
            )
          : [],
        jti: typeof payload.jti === 'string' ? payload.jti : undefined,
        tokenUse:
          payload.tokenUse === 'reactivation' ? 'reactivation' : 'access',
        scope: typeof payload.scope === 'string' ? payload.scope : undefined,
        provider:
          typeof payload.provider === 'string' ? payload.provider : undefined,
        emailVerified:
          typeof payload.emailVerified === 'boolean'
            ? payload.emailVerified
            : undefined,
      };
    } catch (error) {
      if (error instanceof ApiErrorException) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `[correlationId=${correlationId ?? 'none'}] Auth introspection unavailable: ${message}`,
      );
      throw new ApiErrorException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'DEPENDENCY_UNAVAILABLE',
        'Authentication introspection service is unavailable',
      );
    }
  }

  /**
   * Atomically consumes a single-use reactivation token in auth-service before
   * committing account reactivation in user-service.
   */
  async consumeReactivationToken(
    jti: string,
    userId: string,
    correlationId?: string,
  ): Promise<boolean> {
    const serviceToken = process.env.INTROSPECTION_SERVICE_TOKEN?.trim();
    if (!serviceToken) {
      throw new ApiErrorException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'DEPENDENCY_UNAVAILABLE',
        'Authentication introspection is not configured',
      );
    }

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-service-token': serviceToken,
      };
      if (correlationId) {
        headers['x-correlation-id'] = correlationId;
      }

      const response = await fetch(this.consumeReactivationUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jti, userId }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        throw new Error(`Reactivation consume HTTP ${response.status}`);
      }

      const payload = (await response.json()) as { consumed?: unknown };
      if (typeof payload?.consumed !== 'boolean') {
        throw new Error('Malformed reactivation consume response');
      }

      return payload.consumed;
    } catch (error) {
      if (error instanceof ApiErrorException) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `[correlationId=${correlationId ?? 'none'}] Failed to consume reactivation token: ${message}`,
      );
      throw new ApiErrorException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'DEPENDENCY_UNAVAILABLE',
        'Authentication reactivation verification service is unavailable',
      );
    }
  }
}
