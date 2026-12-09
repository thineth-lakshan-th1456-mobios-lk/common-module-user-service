import { Injectable, Logger } from '@nestjs/common';
import { VerificationChannel } from '../config/account-verification.config';
import {
  EmailVerificationDispatchInput,
  MobileOtpDispatchInput,
  VerificationDeliveryPort,
} from './verification-delivery.interface';

export interface DevCapturedOtpRecord {
  userId: string;
  channel: VerificationChannel;
  otp: string;
  target: string;
  expiresAt: string;
  capturedAt: string;
}

export function isDevOtpCaptureEnabled(): boolean {
  const nodeEnv = (process.env.NODE_ENV ?? 'development')
    .trim()
    .toLowerCase();
  if (nodeEnv === 'production') {
    return false;
  }
  return (
    (process.env.VERIFICATION_DEV_OTP_CAPTURE_ENABLED ?? '')
      .trim()
      .toLowerCase() === 'true'
  );
}

@Injectable()
export class DevVerificationDeliveryAdapter
  implements VerificationDeliveryPort
{
  private readonly logger = new Logger(DevVerificationDeliveryAdapter.name);
  private readonly store = new Map<string, DevCapturedOtpRecord>();

  private buildKey(userId: string, channel: VerificationChannel): string {
    return `${userId}:${channel}`;
  }

  async sendEmailVerification(
    input: EmailVerificationDispatchInput,
  ): Promise<void> {
    // Never log plaintext OTP codes.
    this.logger.log(
      `[correlationId=${input.correlationId ?? 'none'}] Dispatched email OTP (dev capture) for user=${input.userId} expiresAt=${input.expiresAt.toISOString()}`,
    );

    if (!isDevOtpCaptureEnabled()) {
      return;
    }

    this.store.set(this.buildKey(input.userId, 'email'), {
      userId: input.userId,
      channel: 'email',
      otp: input.otp,
      target: input.toEmail,
      expiresAt: input.expiresAt.toISOString(),
      capturedAt: new Date().toISOString(),
    });
  }

  async sendMobileOtp(input: MobileOtpDispatchInput): Promise<void> {
    // Never log plaintext OTP codes.
    this.logger.log(
      `[correlationId=${input.correlationId ?? 'none'}] Dispatched mobile OTP (dev capture) for user=${input.userId} expiresAt=${input.expiresAt.toISOString()}`,
    );

    if (!isDevOtpCaptureEnabled()) {
      return;
    }

    this.store.set(this.buildKey(input.userId, 'mobile'), {
      userId: input.userId,
      channel: 'mobile',
      otp: input.otp,
      target: input.toMobileNumber,
      expiresAt: input.expiresAt.toISOString(),
      capturedAt: new Date().toISOString(),
    });
  }

  getCapturedOtp(
    userId: string,
    channel: VerificationChannel,
  ): DevCapturedOtpRecord | null {
    if (!isDevOtpCaptureEnabled()) {
      return null;
    }
    return this.store.get(this.buildKey(userId, channel)) ?? null;
  }

  getCapturedOtpsForUser(userId: string): {
    email: DevCapturedOtpRecord | null;
    mobile: DevCapturedOtpRecord | null;
  } {
    if (!isDevOtpCaptureEnabled()) {
      return { email: null, mobile: null };
    }
    return {
      email: this.store.get(this.buildKey(userId, 'email')) ?? null,
      mobile: this.store.get(this.buildKey(userId, 'mobile')) ?? null,
    };
  }
}
