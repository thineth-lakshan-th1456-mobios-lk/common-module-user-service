import { Body, Controller, Get, Post, Req, UseGuards } from '@nestjs/common';
import {
  AuthenticatedRequest,
  JwtAuthGuard,
} from '../auth/jwt/jwt-auth.guard';
import { RegisterUserDto } from './dto/register-user.dto';
import {
  CreateOAuthUserPayload,
  CreateOAuthUserResult,
  DeleteOAuthUserPayload,
  DeleteOAuthUserResult,
  UsersService,
} from './users.service';

@ApiTags('Users (Legacy / Internal)')
@Controller('users')
export class UsersController {
  private readonly logger = new Logger(UsersController.name);

  constructor(private readonly usersService: UsersService) { }

  /**
   * Registers a new user and delegates credential creation to auth-service via RabbitMQ.
   */
  @Post('register')
  register(@Body() registerUserDto: RegisterUserDto) {
    return this.usersService.register(registerUserDto);
  }

  /**
   * Returns the authenticated user's JWT claims.
   */
  @UseGuards(JwtAuthGuard)
  @Get('me')
  me(@Req() req: AuthenticatedRequest) {
    return req.user;
  }

  /**
   * Lists all registered users in PostgreSQL.
   */
  @UseGuards(JwtAuthGuard)
  @Get()
  findAll() {
    return this.usersService.findAll();
  }

  /**
   * Lists Outbox events in PostgreSQL.
   */
  @UseGuards(JwtAuthGuard)
  @Get('outbox')
  findOutbox() {
    return this.usersService.findOutbox();
  }

  /**
   * Simple health check endpoint.
   */
  @Get('health')
  health() {
    return { status: 'ok', service: 'user-service' };
  }
}
