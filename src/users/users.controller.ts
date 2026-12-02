import { Body, Controller, Get, Post } from '@nestjs/common';
import { ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import { RegisterUserDto } from './dto/register-user.dto';
import { UsersService } from './users.service';

@ApiTags('Users (Legacy / Internal)')
@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  /**
   * Registers a new user and delegates credential creation to auth-service via RabbitMQ.
   */
  @Post('register')
  register(@Body() registerUserDto: RegisterUserDto) {
    return this.usersService.register(registerUserDto);
  }

  /**
   * Lists Outbox events in PostgreSQL.
   */
  @ApiExcludeEndpoint()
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
