import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { InternalServiceGuard } from './internal-service.guard';
import { JwtAuthGuard } from './jwt-auth.guard';
import { PermissionsGuard } from './permissions.guard';

@Injectable()
export class AdminOrInternalGuard implements CanActivate {
  constructor(
    private readonly internalServiceGuard: InternalServiceGuard,
    private readonly jwtAuthGuard: JwtAuthGuard,
    private readonly permissionsGuard: PermissionsGuard,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const serviceTokenHeader = request.headers['x-service-token'];

    if (serviceTokenHeader !== undefined) {
      return this.internalServiceGuard.canActivate(context);
    }

    await this.jwtAuthGuard.canActivate(context);
    return this.permissionsGuard.canActivate(context);
  }
}
