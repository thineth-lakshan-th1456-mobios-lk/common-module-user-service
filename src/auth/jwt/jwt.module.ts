import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { readFileSync } from 'fs';
import { join } from 'path';
import { RevocationModule } from '../revocation/revocation.module';
import { JwtAuthGuard } from './jwt-auth.guard';
import {
  JWT_ALGORITHM,
  JWT_DEFAULT_AUDIENCE,
  JWT_DEFAULT_ISSUER,
  JwtAuthService,
} from './jwt.service';

function loadPublicKey(): string {
  const keyPath =
    process.env.JWT_PUBLIC_KEY_PATH || join(process.cwd(), 'keys', 'public.pem');

  try {
    return readFileSync(keyPath, 'utf8');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to load JWT public key at "${keyPath}": ${message}`);
  }
}

@Module({
  imports: [
    RevocationModule,
    JwtModule.registerAsync({
      useFactory: () => ({
        publicKey: loadPublicKey(),
        verifyOptions: {
          algorithms: [JWT_ALGORITHM],
          issuer: process.env.JWT_ISSUER || JWT_DEFAULT_ISSUER,
          audience: process.env.JWT_AUDIENCE || JWT_DEFAULT_AUDIENCE,
        },
      }),
    }),
  ],
  providers: [JwtAuthService, JwtAuthGuard],
  exports: [JwtAuthService, JwtAuthGuard, RevocationModule],
})
export class JwtAuthModule {}
