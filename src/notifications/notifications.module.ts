import { Module } from '@nestjs/common';
import { OutboxModule } from '../messaging/outbox/outbox.module';
import { RabbitMqVerificationDeliveryAdapter } from './rabbitmq-verification-delivery.adapter';
import { VERIFICATION_DELIVERY } from './verification-delivery.interface';

@Module({
  imports: [OutboxModule],
  providers: [
    RabbitMqVerificationDeliveryAdapter,
    {
      provide: VERIFICATION_DELIVERY,
      useExisting: RabbitMqVerificationDeliveryAdapter,
    },
  ],
  exports: [VERIFICATION_DELIVERY, RabbitMqVerificationDeliveryAdapter],
})
export class NotificationsModule {}
