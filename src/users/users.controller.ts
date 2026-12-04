import { Body, Controller, Get, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  Body,
  Controller,
  Get,
  Logger,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  Ctx,
  EventPattern,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import {
  AuthenticatedRequest,
  JwtAuthGuard,
} from '../auth/jwt/jwt-auth.guard';
import { CompleteProfileDto } from './dto/complete-profile.dto';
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

  constructor(private readonly usersService: UsersService) {}

  /**
   * Registers a new user and delegates credential creation to auth-service via RabbitMQ.
   */
  @Post('register')
  register(@Body() registerUserDto: RegisterUserDto) {
    return this.usersService.register(registerUserDto);
  }

  /**
   * Returns the authenticated user's persisted profile and `profileCompleted` status.
   */
  @UseGuards(JwtAuthGuard)
  @Get('me')
  me(@Req() req: AuthenticatedRequest) {
    return this.usersService.getProfile(req.user!.sub);
  }

  /**
   * Completes the authenticated user's profile after OAuth onboarding.
   */
  @UseGuards(JwtAuthGuard)
  @Patch('me/complete-profile')
  completeProfile(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CompleteProfileDto,
  ) {
    return this.usersService.completeProfile(req.user!.sub, dto);
  }

  /**
   * Handles RabbitMQ RPC requests from auth-service to provision an OAuth user profile.
   */
  @MessagePattern('create_oauth_user')
  async handleCreateOAuthUser(
    @Payload() data: CreateOAuthUserPayload,
    @Ctx() context: RmqContext,
  ): Promise<CreateOAuthUserResult> {
    const channel = context.getChannelRef();
    const originalMsg = context.getMessage();

    try {
      const result = await this.usersService.createOAuthUser(data);
      channel.ack(originalMsg);
      return result;
    } catch (error) {
      this.logger.error(
        `Error in "create_oauth_user", routing to DLQ: ${(error as Error).message}`,
      );
      channel.nack(originalMsg, false, false);
      throw error;
    }
  }

  /**
   * Handles Saga compensation events from auth-service (`auth_outbox`) when OAuth user creation must roll back.
   */
  @EventPattern('delete_oauth_user')
  async handleDeleteOAuthUser(
    @Payload() data: DeleteOAuthUserPayload,
    @Ctx() context: RmqContext,
  ): Promise<DeleteOAuthUserResult> {
    const channel = context.getChannelRef();
    const originalMsg = context.getMessage();

    try {
      const result = await this.usersService.deleteOAuthUser(data);
      channel.ack(originalMsg);
      return result;
    } catch (error) {
      this.logger.error(
        `Error in "delete_oauth_user", routing to DLQ: ${(error as Error).message}`,
      );
      channel.nack(originalMsg, false, false);
      return {
        success: false,
        message: (error as Error).message,
        deletedCount: 0,
      };
    }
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
