import { Injectable } from '@nestjs/common';

export type VerificationChannel = 'email' | 'mobile';

export const ALLOWED_VERIFICATION_CHANNELS: readonly VerificationChannel[] = [
  'email',
  'mobile',
];

@Injectable()
export class AccountVerificationConfig {
  readonly enabled: boolean;
  readonly types: VerificationChannel[];
  readonly emailOtpTtlSeconds: number;
  readonly mobileOtpTtlSeconds: number;
  readonly resendCooldownSeconds: number;
  readonly maxResendAttempts: number;
  readonly maxVerifyAttempts: number;

  constructor() {
    this.enabled = AccountVerificationConfig.parseBooleanEnv(
      'AUTH_ACCOUNT_VERIFICATION_ENABLED',
      process.env.AUTH_ACCOUNT_VERIFICATION_ENABLED,
      false,
    );
    this.types = AccountVerificationConfig.parseVerificationTypes(
      process.env.AUTH_ACCOUNT_VERIFICATION_TYPES,
    );
    const emailOtpTtlRaw =
      process.env.VERIFICATION_EMAIL_OTP_TTL_SECONDS ??
      process.env.VERIFICATION_EMAIL_TOKEN_TTL_SECONDS;
    const emailOtpTtlName =
      process.env.VERIFICATION_EMAIL_OTP_TTL_SECONDS !== undefined
        ? 'VERIFICATION_EMAIL_OTP_TTL_SECONDS'
        : 'VERIFICATION_EMAIL_TOKEN_TTL_SECONDS';
    this.emailOtpTtlSeconds = AccountVerificationConfig.parsePositiveInt(
      emailOtpTtlName,
      emailOtpTtlRaw,
      300,
    );
    this.mobileOtpTtlSeconds = AccountVerificationConfig.parsePositiveInt(
      'VERIFICATION_MOBILE_OTP_TTL_SECONDS',
      process.env.VERIFICATION_MOBILE_OTP_TTL_SECONDS,
      300,
    );
    this.resendCooldownSeconds = AccountVerificationConfig.parsePositiveInt(
      'VERIFICATION_RESEND_COOLDOWN_SECONDS',
      process.env.VERIFICATION_RESEND_COOLDOWN_SECONDS,
      60,
    );
    this.maxResendAttempts = AccountVerificationConfig.parsePositiveInt(
      'VERIFICATION_MAX_RESEND_ATTEMPTS',
      process.env.VERIFICATION_MAX_RESEND_ATTEMPTS,
      5,
    );
    this.maxVerifyAttempts = AccountVerificationConfig.parsePositiveInt(
      'VERIFICATION_MAX_VERIFY_ATTEMPTS',
      process.env.VERIFICATION_MAX_VERIFY_ATTEMPTS,
      5,
    );
  }

  hasChannel(channel: VerificationChannel): boolean {
    return this.enabled && this.types.includes(channel);
  }

  static parseBooleanEnv(
    name: string,
    rawValue: string | undefined,
    defaultValue: boolean,
  ): boolean {
    if (rawValue === undefined || rawValue.trim() === '') {
      return defaultValue;
    }
    const normalized = rawValue.trim().toLowerCase();
    if (normalized === 'true') {
      return true;
    }
    if (normalized === 'false') {
      return false;
    }
    throw new Error(
      `Invalid ${name} ("${rawValue}"). Expected "true" or "false".`,
    );
  }

  static parseVerificationTypes(
    rawValue: string | undefined,
  ): VerificationChannel[] {
    if (rawValue === undefined || rawValue.trim() === '') {
      return ['email'];
    }

    const parts = rawValue
      .split(',')
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part.length > 0);

    if (parts.length === 0) {
      throw new Error(
        'Invalid AUTH_ACCOUNT_VERIFICATION_TYPES: must contain email, mobile, or email,mobile',
      );
    }

    const unique: VerificationChannel[] = [];
    for (const part of parts) {
      if (
        !(ALLOWED_VERIFICATION_CHANNELS as readonly string[]).includes(part)
      ) {
        throw new Error(
          `Invalid AUTH_ACCOUNT_VERIFICATION_TYPES value "${part}". Allowed: email, mobile, email,mobile`,
        );
      }
      const channel = part as VerificationChannel;
      if (!unique.includes(channel)) {
        unique.push(channel);
      }
    }

    return unique;
  }

  private static parsePositiveInt(
    name: string,
    rawValue: string | undefined,
    defaultValue: number,
  ): number {
    if (rawValue === undefined || rawValue.trim() === '') {
      return defaultValue;
    }
    const parsed = Number(rawValue.trim());
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new Error(
        `Invalid ${name} ("${rawValue}"). Expected positive integer.`,
      );
    }
    return parsed;
  }
}
