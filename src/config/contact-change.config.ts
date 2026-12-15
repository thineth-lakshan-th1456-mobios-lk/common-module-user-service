export type ContactChangeChannel = 'email' | 'mobile';

export interface ContactChangeConfig {
  emailOtpTtlSeconds: number;
  mobileOtpTtlSeconds: number;
  resendCooldownSeconds: number;
  maxVerifyAttempts: number;
  otpLength: number;
  otpHmacSecret: string;
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  name: string,
): number {
  if (!raw || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

export function loadContactChangeConfig(): ContactChangeConfig {
  const emailOtpTtlSeconds = parsePositiveInt(
    process.env.CONTACT_CHANGE_EMAIL_OTP_TTL_SECONDS ??
      process.env.VERIFICATION_EMAIL_OTP_TTL_SECONDS,
    300,
    'CONTACT_CHANGE_EMAIL_OTP_TTL_SECONDS',
  );
  const mobileOtpTtlSeconds = parsePositiveInt(
    process.env.CONTACT_CHANGE_MOBILE_OTP_TTL_SECONDS ??
      process.env.VERIFICATION_MOBILE_OTP_TTL_SECONDS,
    300,
    'CONTACT_CHANGE_MOBILE_OTP_TTL_SECONDS',
  );
  const resendCooldownSeconds = parsePositiveInt(
    process.env.CONTACT_CHANGE_RESEND_COOLDOWN_SECONDS ??
      process.env.VERIFICATION_RESEND_COOLDOWN_SECONDS,
    60,
    'CONTACT_CHANGE_RESEND_COOLDOWN_SECONDS',
  );
  const maxVerifyAttempts = parsePositiveInt(
    process.env.CONTACT_CHANGE_MAX_VERIFY_ATTEMPTS ??
      process.env.VERIFICATION_MAX_VERIFY_ATTEMPTS,
    5,
    'CONTACT_CHANGE_MAX_VERIFY_ATTEMPTS',
  );
  const otpLength = parsePositiveInt(
    process.env.CONTACT_CHANGE_OTP_LENGTH,
    6,
    'CONTACT_CHANGE_OTP_LENGTH',
  );
  if (otpLength < 4 || otpLength > 10) {
    throw new Error('CONTACT_CHANGE_OTP_LENGTH must be between 4 and 10');
  }

  const configuredSecret = (
    process.env.CONTACT_CHANGE_OTP_SECRET ??
    process.env.OTP_HMAC_SECRET ??
    ''
  ).trim();
  if (!configuredSecret && process.env.NODE_ENV === 'production') {
    throw new Error(
      'CONTACT_CHANGE_OTP_SECRET (or OTP_HMAC_SECRET) is required in production',
    );
  }

  return {
    emailOtpTtlSeconds,
    mobileOtpTtlSeconds,
    resendCooldownSeconds,
    maxVerifyAttempts,
    otpLength,
    otpHmacSecret:
      configuredSecret || 'dev-only-contact-change-otp-hmac-secret',
  };
}
