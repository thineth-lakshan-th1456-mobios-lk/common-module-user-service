import type { EntityManager } from 'typeorm';

export const VERIFICATION_DELIVERY = 'VERIFICATION_DELIVERY';

export interface EmailVerificationDispatchInput {
  userId: string;
  toEmail: string;
  otp: string;
  expiresAt: Date;
  recipientName?: string;
  correlationId?: string;
  idempotencyKey?: string;
  transactionManager?: EntityManager;
}

export interface MobileOtpDispatchInput {
  userId: string;
  toMobileNumber: string;
  otp: string;
  expiresAt: Date;
  correlationId?: string;
  idempotencyKey?: string;
  transactionManager?: EntityManager;
}

export interface VerificationDeliveryPort {
  sendEmailVerification(input: EmailVerificationDispatchInput): Promise<void>;
  sendMobileOtp(input: MobileOtpDispatchInput): Promise<void>;
}
