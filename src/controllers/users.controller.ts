import { Body, Controller, Get, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { RegisterUserDto } from '../dto/register-user.dto';
import { UsersService } from '../services/users.service';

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
   * Simple health check endpoint.
   */
  @Get('health')
  health() {
    return { status: 'ok', service: 'user-service' };
  }
}
