import { Body, Controller, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ResponseMessage } from '../common/decorators/response-message.decorator';
import { RegisterUserDto } from '../dto/register-user.dto';
import { UsersService } from '../services/users.service';

@ApiTags('Users')
@Controller('v1/users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  /**
   * Registers a new user and delegates credential creation to auth-service via RabbitMQ.
   */
  @Post('register')
  @ResponseMessage('User registered and credentials created successfully')
  @ApiOperation({ summary: 'Register a new user account' })
  async register(@Body() registerUserDto: RegisterUserDto) {
    const result = await this.usersService.register(registerUserDto);
    return result.user;
  }
}
