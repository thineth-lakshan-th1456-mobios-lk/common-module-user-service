export const VERIFICATION_DELIVERY = 'VERIFICATION_DELIVERY';

export interface EmailVerificationDispatchInput {
  userId: string;
  toEmail: string;
  otp: string;
  expiresAt: Date;
  correlationId?: string;
}

export interface MobileOtpDispatchInput {
  userId: string;
  toMobileNumber: string;
  otp: string;
  expiresAt: Date;
  correlationId?: string;
}

export interface VerificationDeliveryPort {
  sendEmailVerification(input: EmailVerificationDispatchInput): Promise<void>;
  sendMobileOtp(input: MobileOtpDispatchInput): Promise<void>;
}
