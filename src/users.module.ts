import { Module } from '@nestjs/common';
import { ClientsModule, Transport } from '@nestjs/microservices';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RevocationModule } from './common/auth/revocation.module';
import { USER_ENTITIES } from './database/entities';
import { AuthClientModule } from './common/auth/auth-client.module';
import { AdminOrInternalGuard } from './common/guards/admin-or-internal.guard';
import { InternalServiceGuard } from './common/guards/internal-service.guard';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { PermissionsGuard } from './common/guards/permissions.guard';
import { DatabaseService } from './database/database.service';
import { StorageModule } from './storage/storage.module';
import { AccountPolicyConfig } from './config/account-policy.config';
import { AccountVerificationConfig } from './config/account-verification.config';
import { AddressBookConfig } from './config/address-book.config';
import { NotificationsModule } from './notifications/notifications.module';
import { OutboxService } from './messaging/outbox/outbox.service';
import { SagaTimeoutSweeper } from './messaging/saga/saga-timeout.sweeper';
import { HealthController } from './controllers/health.controller';
import { UsersLifecycleController } from './controllers/users-lifecycle.controller';
import { UsersLifecycleService } from './services/users-lifecycle.service';
import { UsersMeProfileController } from './controllers/users-me-profile.controller';
import { UsersProfileController } from './controllers/users-profile.controller';
import { UsersSagaController } from './controllers/users-saga.controller';
import { UsersSearchController } from './controllers/users-search.controller';
import { UsersVerificationController } from './controllers/users-verification.controller';
import { UsersAddressesController } from './controllers/users-addresses.controller';
import { UsersInternalAddressesController } from './controllers/users-internal-addresses.controller';
import { UsersContactController } from './controllers/users-contact.controller';
import { UsersController } from './controllers/users.controller';
import { AccountVerificationService } from './services/account-verification.service';
import { ContactChangeService } from './services/contact-change.service';
import { UserAddressesService } from './services/user-addresses.service';
import { UsersService } from './services/users.service';

@Module({
  imports: [
    TypeOrmModule.forFeature(USER_ENTITIES),
    RevocationModule,
    AuthClientModule,
    NotificationsModule,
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
    HealthController,
    UsersController,
    UsersMeProfileController,
    UsersProfileController,
    UsersSearchController,
    UsersVerificationController,
    UsersAddressesController,
    UsersInternalAddressesController,
    UsersContactController,
    UsersLifecycleController,
    UsersSagaController,
  ],
  providers: [
    AccountPolicyConfig,
    AccountVerificationConfig,
    AddressBookConfig,
    AccountVerificationService,
    ContactChangeService,
    UserAddressesService,
    UsersService,
    DatabaseService,
    OutboxService,
    UsersLifecycleService,
    SagaTimeoutSweeper,
    InternalServiceGuard,
    JwtAuthGuard,
    PermissionsGuard,
    AdminOrInternalGuard,
  ],
  exports: [AccountPolicyConfig, AddressBookConfig, UserAddressesService],
})
export class UsersModule {}
