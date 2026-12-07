import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';

export const REDIS_CLIENT = 'REDIS_CLIENT';
export const REVOKED_SESSION_KEY_PREFIX = 'revoked_session:';

export interface RedisDenylistClient {
  set(
    key: string,
    value: string,
    expiryMode: 'EX',
    time: number,
  ): Promise<unknown>;
  exists(...keys: string[]): Promise<number>;
  quit?(): Promise<unknown>;
  disconnect?(): void;
}

@Injectable()
export class RevocationService implements OnModuleDestroy {
  private readonly logger = new Logger(RevocationService.name);
  private readonly failOpen = process.env.DENYLIST_FAIL_OPEN === 'true';

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: RedisDenylistClient,
  ) {}

  async onModuleDestroy(): Promise<void> {
    if (typeof this.redis.quit === 'function') {
      await this.redis.quit().catch(() => this.redis.disconnect?.());
    } else {
      this.redis.disconnect?.();
    }
  }

  /**
   * Stores a revoked session ID (`sid`) in Redis until its JWT expiration timestamp (`exp`).
   * Skips Redis writes when the token has already expired (`ttl <= 0`).
   */
  async revokeSession(sid: string, exp: number): Promise<void> {
    if (!sid || !Number.isFinite(exp)) {
      return;
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    const ttlSeconds = Math.floor(exp) - nowSeconds;

    if (ttlSeconds <= 0) {
      this.logger.debug(
        `Skipping denylist write for already-expired session ${sid}`,
      );
      return;
    }

    await this.redis.set(
      `${REVOKED_SESSION_KEY_PREFIX}${sid}`,
      '1',
      'EX',
      ttlSeconds,
    );
    this.logger.log(`Denylisted session ${sid} in Redis for ${ttlSeconds}s`);
  }

  /**
   * Checks whether `sid` is present in the Redis revocation denylist.
   * Fails closed by default if Redis is unreachable (unless DENYLIST_FAIL_OPEN=true).
   */
  async isRevoked(sid: string): Promise<boolean> {
    try {
      const exists = await this.redis.exists(
        `${REVOKED_SESSION_KEY_PREFIX}${sid}`,
      );
      return exists === 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.failOpen) {
        this.logger.warn(
          `Redis denylist check failed (fail-open enabled): ${message}`,
        );
        return false;
      }
      this.logger.error(`Redis denylist check failed: ${message}`);
      throw new ServiceUnavailableException(
        'Session revocation service temporarily unavailable',
      );
    }
  }
}
