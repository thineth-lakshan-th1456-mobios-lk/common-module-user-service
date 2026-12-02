import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { createPublicKey, JsonWebKey as CryptoJsonWebKey } from 'crypto';
import { ApiErrorException } from '../common/errors/api-error.exception';

interface JwkEntry {
  kty?: string;
  n?: string;
  e?: string;
  use?: string;
  alg?: string;
  kid?: string;
}

interface JwksResponse {
  keys?: JwkEntry[];
}

@Injectable()
export class JwksService {
  private readonly logger = new Logger(JwksService.name);
  private readonly jwksUrl: string;
  private readonly cacheTtlMs: number;
  private readonly timeoutMs: number;

  private cachedKeys = new Map<string, string>();
  private cacheExpiresAt = 0;
  private inFlightRefresh: Promise<void> | null = null;

  constructor() {
    const authBaseUrl = (
      process.env.AUTH_SERVICE_BASE_URL || 'http://localhost:3001'
    ).replace(/\/+$/, '');
    this.jwksUrl =
      process.env.AUTH_JWKS_URL?.trim() || `${authBaseUrl}/.well-known/jwks.json`;
    this.cacheTtlMs = Number(process.env.JWKS_CACHE_TTL_MS) || 300_000;
    this.timeoutMs = Number(process.env.JWKS_TIMEOUT_MS) || 2_000;
  }

  /**
   * Returns PEM public key for the given kid, refreshing JWKS on expiry or unknown kid.
   */
  async getPublicKey(
    kid: string,
    correlationId?: string,
  ): Promise<string | null> {
    const now = Date.now();
    if (now < this.cacheExpiresAt && this.cachedKeys.has(kid)) {
      return this.cachedKeys.get(kid) ?? null;
    }

    await this.refreshKeys(correlationId);
    return this.cachedKeys.get(kid) ?? null;
  }

  private async refreshKeys(correlationId?: string): Promise<void> {
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }

    this.inFlightRefresh = (async () => {
      try {
        const headers: Record<string, string> = {};
        if (correlationId) {
          headers['x-correlation-id'] = correlationId;
        }

        const response = await fetch(this.jwksUrl, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(this.timeoutMs),
        });

        if (!response.ok) {
          throw new Error(`JWKS HTTP ${response.status}`);
        }

        const body = (await response.json()) as JwksResponse;
        if (!Array.isArray(body?.keys)) {
          throw new Error('Malformed JWKS response: keys array missing');
        }

        const nextKeys = new Map<string, string>();
        for (const entry of body.keys) {
          if (
            entry?.kty !== 'RSA' ||
            typeof entry.kid !== 'string' ||
            !entry.kid.trim() ||
            (entry.alg && entry.alg !== 'RS256') ||
            (entry.use && entry.use !== 'sig')
          ) {
            continue;
          }

          const pem = createPublicKey({
            key: entry as unknown as CryptoJsonWebKey,
            format: 'jwk',
          })
            .export({ type: 'spki', format: 'pem' })
            .toString();

          nextKeys.set(entry.kid, pem);
        }

        this.cachedKeys = nextKeys;
        this.cacheExpiresAt = Date.now() + this.cacheTtlMs;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(
          `[correlationId=${correlationId ?? 'none'}] Failed to fetch JWKS: ${message}`,
        );
        throw new ApiErrorException(
          HttpStatus.SERVICE_UNAVAILABLE,
          'DEPENDENCY_UNAVAILABLE',
          'Authentication key service is unavailable',
        );
      } finally {
        this.inFlightRefresh = null;
      }
    })();

    return this.inFlightRefresh;
  }
}
