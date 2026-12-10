import { Injectable, Logger } from '@nestjs/common';
import {
  EmailVerificationDispatchInput,
  MobileOtpDispatchInput,
  VerificationDeliveryPort,
} from './verification-delivery.interface';

@Injectable()
export class LoggingVerificationDeliveryAdapter
  implements VerificationDeliveryPort
{
  private readonly logger = new Logger(LoggingVerificationDeliveryAdapter.name);

  async sendEmailVerification(
    input: EmailVerificationDispatchInput,
  ): Promise<void> {
    // Never log plaintext OTP codes.
    this.logger.log(
      `[correlationId=${input.correlationId ?? 'none'}] Dispatched email OTP for user=${input.userId} expiresAt=${input.expiresAt.toISOString()}`,
    );
  }

  async sendMobileOtp(input: MobileOtpDispatchInput): Promise<void> {
    // Never log plaintext OTP codes.
    this.logger.log(
      `[correlationId=${input.correlationId ?? 'none'}] Dispatched mobile OTP for user=${input.userId} expiresAt=${input.expiresAt.toISOString()}`,
    );
  }
}
