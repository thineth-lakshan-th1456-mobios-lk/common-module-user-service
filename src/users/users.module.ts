import { Module } from '@nestjs/common';
import { ClientsModule, Transport } from '@nestjs/microservices';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RevocationModule } from '../auth/revocation/revocation.module';
import { USER_ENTITIES } from '../entities';
import { AuthClientModule } from '../auth/auth-client.module';
import { DatabaseService } from '../database/database.service';
import { StorageModule } from '../storage/storage.module';
import { AccountPolicyConfig } from './config/account-policy.config';
import { OutboxService } from './outbox.service';
import { SagaTimeoutSweeper } from './saga-timeout.sweeper';
import { UsersLifecycleController } from './users-lifecycle.controller';
import { UsersLifecycleService } from './users-lifecycle.service';
import { UsersMeProfileController } from './users-me-profile.controller';
import { UsersProfileController } from './users-profile.controller';
import { UsersSagaController } from './users-saga.controller';
import { UsersSearchController } from './users-search.controller';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

@Module({
  imports: [
    TypeOrmModule.forFeature(USER_ENTITIES),
    RevocationModule,
    AuthClientModule,
    StorageModule,
    ClientsModule.register([
      {
        name: 'AUTH_SERVICE',
        transport: Transport.RMQ,
        options: {
          urls: [
            process.env.RABBITMQ_URL || 'amqp://guest:guest@localhost:5672',
          ],
          queue: 'auth_queue',
          persistent: true,
          queueOptions: {
            durable: true,
            arguments: {
              'x-dead-letter-exchange': 'auth_dlx',
              'x-dead-letter-routing-key': 'auth_dlq',
            },
          },
        },
      },
    ]),
  ],
  controllers: [
    UsersController,
    UsersMeProfileController,
    UsersProfileController,
    UsersSearchController,
    UsersLifecycleController,
    UsersSagaController,
  ],
  providers: [
    AccountPolicyConfig,
    UsersService,
    DatabaseService,
    OutboxService,
    UsersLifecycleService,
    SagaTimeoutSweeper,
  ],
  exports: [AccountPolicyConfig],
})
export class UsersModule {}
