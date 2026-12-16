import { Body, Controller, Logger, Post } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ResponseMessage } from '../common/decorators/response-message.decorator';
import { RegisterUserDto } from '../dto/register-user.dto';
import { UsersService } from '../services/users.service';

@ApiTags('Users')
@Controller('v1/users')
export class UsersController {
  private readonly logger = new Logger(UsersController.name);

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

  /**
   * RabbitMQ RPC handler used by auth_service to resolve userId by mobile number.
   */
  @MessagePattern('find_user_by_mobile')
  async handleFindUserByMobile(
    @Payload() data: { mobileNumber?: unknown } | undefined,
    @Ctx() context: RmqContext,
  ): Promise<{ found: boolean; userId?: string }> {
    const channel = context.getChannelRef() as {
      ack: (msg: unknown) => void;
      nack: (msg: unknown, allUpTo: boolean, requeue: boolean) => void;
    };
    const originalMsg = context.getMessage();

    try {
      const mobileNumber =
        typeof data?.mobileNumber === 'string' ? data.mobileNumber : '';
      const result =
        await this.usersService.findActiveUserByMobile(mobileNumber);
      channel.ack(originalMsg);
      return result;
    } catch (error) {
      const errName = error instanceof Error ? error.name : 'UnknownError';
      this.logger.error(
        `Failed to process "find_user_by_mobile" RPC: ${errName}`,
      );
      channel.nack(originalMsg, false, false);
      return { found: false };
    }
  }
}
