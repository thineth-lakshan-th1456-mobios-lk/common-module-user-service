import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { JwtAuthGuard } from '../guards/jwt-auth.guard';
import { PermissionsGuard } from '../guards/permissions.guard';
import { IntrospectionService } from './introspection.service';
import { JwksService } from './jwks.service';

@Module({
  imports: [JwtModule.register({})],
  providers: [
    JwksService,
    IntrospectionService,
    JwtAuthGuard,
    PermissionsGuard,
  ],
  exports: [
    JwtModule,
    JwksService,
    IntrospectionService,
    JwtAuthGuard,
    PermissionsGuard,
  ],
})
export class AuthClientModule {}
