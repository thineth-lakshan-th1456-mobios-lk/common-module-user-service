import { Module } from '@nestjs/common';
import { ClientsModule, Transport } from '@nestjs/microservices';
import { JwtAuthModule } from '../auth/jwt/jwt.module';
import { DatabaseService } from '../database/database.service';
import { OutboxService } from './outbox.service';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

@Module({
  imports: [
    JwtAuthModule,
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
  controllers: [UsersController],
  providers: [UsersService, DatabaseService, OutboxService],
})
export class UsersModule {}
