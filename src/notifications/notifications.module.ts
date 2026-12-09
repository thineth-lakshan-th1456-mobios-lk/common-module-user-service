import { Module } from '@nestjs/common';
import {
  DevVerificationDeliveryAdapter,
  isDevOtpCaptureEnabled,
} from './dev-verification-delivery.adapter';
import { DevVerificationOtpController } from './dev-verification-otp.controller';
import { LoggingVerificationDeliveryAdapter } from './logging-verification-delivery.adapter';
import { VERIFICATION_DELIVERY } from './verification-delivery.interface';

@Module({
  controllers: isDevOtpCaptureEnabled() ? [DevVerificationOtpController] : [],
  providers: [
    LoggingVerificationDeliveryAdapter,
    DevVerificationDeliveryAdapter,
    {
      provide: VERIFICATION_DELIVERY,
      useFactory: (
        loggingAdapter: LoggingVerificationDeliveryAdapter,
        devAdapter: DevVerificationDeliveryAdapter,
      ) => (isDevOtpCaptureEnabled() ? devAdapter : loggingAdapter),
      inject: [
        LoggingVerificationDeliveryAdapter,
        DevVerificationDeliveryAdapter,
      ],
    },
  ],
  exports: [VERIFICATION_DELIVERY, DevVerificationDeliveryAdapter],
})
export class NotificationsModule {}
