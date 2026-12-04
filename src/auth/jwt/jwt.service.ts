import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { RevocationService } from '../revocation/revocation.service';

export interface JwtPayload {
  sub: string;
  email: string;
  sid: string;
  iat?: number;
  exp?: number;
  iss?: string;
  aud?: string | string[];
}

export const JWT_ALGORITHM = 'RS256' as const;
export const JWT_DEFAULT_ISSUER = 'auth-service';
export const JWT_DEFAULT_AUDIENCE = 'rabbitmq-app';

@Injectable()
export class JwtAuthService {
  private readonly issuer = process.env.JWT_ISSUER || JWT_DEFAULT_ISSUER;
  private readonly audience = process.env.JWT_AUDIENCE || JWT_DEFAULT_AUDIENCE;

  constructor(
    private readonly jwtService: JwtService,
    private readonly revocationService: RevocationService,
  ) {}

  /**
   * Verifies an RS256 JWT signature/claims and validates that its session `sid`
   * has not been revoked in the Redis denylist.
   */
  async verifyToken(token: string): Promise<JwtPayload> {
    const payload = await this.jwtService.verifyAsync<JwtPayload>(token, {
      algorithms: [JWT_ALGORITHM],
      issuer: this.issuer,
      audience: this.audience,
    });

    return this.validateToken(payload);
  }

  /**
   * Validates required session claims and rejects revoked sessions with 401.
   */
  async validateToken(payload: JwtPayload): Promise<JwtPayload> {
    if (!payload?.sub || typeof payload.sid !== 'string' || !payload.sid) {
      throw new UnauthorizedException('Missing session ID');
    }

    if (await this.revocationService.isRevoked(payload.sid)) {
      throw new UnauthorizedException('Session revoked');
    }

    return payload;
  }
}
