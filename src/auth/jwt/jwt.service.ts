import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';

export interface JwtPayload {
  sub: string;
  email: string;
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

  constructor(private readonly jwtService: JwtService) {}

  /**
   * Verifies an RS256 JWT against the configured public key, issuer, and audience.
   */
  verifyToken(token: string): Promise<JwtPayload> {
    return this.jwtService.verifyAsync<JwtPayload>(token, {
      algorithms: [JWT_ALGORITHM],
      issuer: this.issuer,
      audience: this.audience,
    });
  }
}
