import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import { ApiErrorException } from '../common/errors/api-error.exception';
import {
  ContactChangeChannel,
  ContactChangeConfig,
  loadContactChangeConfig,
} from '../config/contact-change.config';
import { DatabaseService } from '../database/database.service';
import { OutboxService } from '../messaging/outbox/outbox.service';
import {
  VERIFICATION_DELIVERY,
  VerificationDeliveryPort,
} from '../notifications/verification-delivery.interface';

export const AUTH_EMAIL_UPDATED_EVENT = 'auth.account.email_updated.v1';

interface LockedUserRow {
  id: string;
  email: string;
  mobile_number: string | null;
  status: string;
}

interface PendingContactChangeRow {
  id: string;
  user_id: string;
  channel: ContactChangeChannel;
  new_value: string;
  otp_hash: string;
  expires_at: Date | string;
  attempts: number;
  resend_count: number;
  last_sent_at: Date | string;
  status: 'PENDING' | 'VERIFIED' | 'INVALIDATED';
}

export interface ContactChangeRequestResult {
  channel: ContactChangeChannel;
  pendingEmail?: string;
  pendingMobileNumber?: string;
  expiresAt: string;
  resendCooldownSeconds: number;
}

export interface EmailChangeVerifiedResult {
  email: string;
  emailVerified: boolean;
  emailVerifiedAt: string;
}

export interface MobileChangeVerifiedResult {
  mobileNumber: string;
  mobileVerified: boolean;
  mobileVerifiedAt: string;
}

@Injectable()
export class ContactChangeService {
  private readonly logger = new Logger(ContactChangeService.name);
  private readonly config: ContactChangeConfig;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly outboxService: OutboxService,
    @Inject(VERIFICATION_DELIVERY)
    private readonly verificationDelivery: VerificationDeliveryPort,
  ) {
    this.config = loadContactChangeConfig();
  }

  private generateOtp(): string {
    const min = 10 ** (this.config.otpLength - 1);
    const max = 10 ** this.config.otpLength;
    return String(randomInt(min, max));
  }

  private hashOtp(
    userId: string,
    channel: ContactChangeChannel,
    targetValue: string,
    otp: string,
  ): string {
    return createHmac('sha256', this.config.otpHmacSecret)
      .update(`${userId}:${channel}:${targetValue}:${otp}`)
      .digest('hex');
  }

  private verifyOtpHash(
    expectedHash: string,
    userId: string,
    channel: ContactChangeChannel,
    targetValue: string,
    rawOtp: string,
  ): boolean {
    const actualHash = this.hashOtp(userId, channel, targetValue, rawOtp);
    const expectedBuf = Buffer.from(expectedHash, 'hex');
    const actualBuf = Buffer.from(actualHash, 'hex');
    if (expectedBuf.length === 0 || expectedBuf.length !== actualBuf.length) {
      return false;
    }
    return timingSafeEqual(expectedBuf, actualBuf);
  }

  async requestEmailChange(
    userId: string,
    rawEmail: string,
    correlationId = 'none',
  ): Promise<ContactChangeRequestResult> {
    const normalizedEmail = rawEmail.trim().toLowerCase();
    const { otp, expiresAt } = await this.createPendingRequest(
      userId,
      'email',
      normalizedEmail,
      this.config.emailOtpTtlSeconds,
    );

    await this.verificationDelivery.sendEmailVerification({
      userId,
      toEmail: normalizedEmail,
      otp,
      expiresAt,
      correlationId,
    });

    this.logger.log(
      `[correlationId=${correlationId}] Issued email change OTP for user=${userId}`,
    );

    return {
      channel: 'email',
      pendingEmail: normalizedEmail,
      expiresAt: expiresAt.toISOString(),
      resendCooldownSeconds: this.config.resendCooldownSeconds,
    };
  }

  async requestMobileChange(
    userId: string,
    rawMobileNumber: string,
    correlationId = 'none',
  ): Promise<ContactChangeRequestResult> {
    const normalizedMobile = rawMobileNumber.trim();
    const { otp, expiresAt } = await this.createPendingRequest(
      userId,
      'mobile',
      normalizedMobile,
      this.config.mobileOtpTtlSeconds,
    );

    await this.verificationDelivery.sendMobileOtp({
      userId,
      toMobileNumber: normalizedMobile,
      otp,
      expiresAt,
      correlationId,
    });

    this.logger.log(
      `[correlationId=${correlationId}] Issued mobile change OTP for user=${userId}`,
    );

    return {
      channel: 'mobile',
      pendingMobileNumber: normalizedMobile,
      expiresAt: expiresAt.toISOString(),
      resendCooldownSeconds: this.config.resendCooldownSeconds,
    };
  }

  async verifyEmailChange(
    userId: string,
    rawOtp: string,
    correlationId = 'none',
  ): Promise<EmailChangeVerifiedResult> {
    const verified = await this.verifyPendingRequest(
      userId,
      'email',
      rawOtp,
      correlationId,
    );

    this.outboxService.triggerImmediateFlush();
    this.logger.log(
      `[correlationId=${correlationId}] Verified email change for user=${userId}`,
    );

    return {
      email: verified.newValue,
      emailVerified: true,
      emailVerifiedAt: verified.verifiedAt,
    };
  }

  async verifyMobileChange(
    userId: string,
    rawOtp: string,
    correlationId = 'none',
  ): Promise<MobileChangeVerifiedResult> {
    const verified = await this.verifyPendingRequest(
      userId,
      'mobile',
      rawOtp,
      correlationId,
    );

    this.logger.log(
      `[correlationId=${correlationId}] Verified mobile change for user=${userId}`,
    );

    return {
      mobileNumber: verified.newValue,
      mobileVerified: true,
      mobileVerifiedAt: verified.verifiedAt,
    };
  }

  private async createPendingRequest(
    userId: string,
    channel: ContactChangeChannel,
    normalizedValue: string,
    ttlSeconds: number,
  ): Promise<{ otp: string; expiresAt: Date }> {
    const otp = this.generateOtp();
    const otpHash = this.hashOtp(userId, channel, normalizedValue, otp);
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

    await this.databaseService.withTransaction(async (client) => {
      const userRes = await client.query<LockedUserRow>(
        `SELECT id, email, mobile_number, status
         FROM users
         WHERE id = $1 AND deleted_at IS NULL
         FOR UPDATE`,
        [userId],
      );
      const user = userRes.rows[0];
      if (!user) {
        throw new ApiErrorException(
          HttpStatus.NOT_FOUND,
          'USER_NOT_FOUND',
          'Authenticated user profile was not found',
        );
      }
      if (user.status !== 'ACTIVE') {
        throw new ApiErrorException(
          HttpStatus.CONFLICT,
          'ACCOUNT_NOT_ACTIVE',
          'Account must be ACTIVE to change contact details',
        );
      }

      if (channel === 'email') {
        if (user.email.toLowerCase() === normalizedValue) {
          throw new ApiErrorException(
            HttpStatus.CONFLICT,
            'SAME_EMAIL',
            'New email must be different from your current active email',
          );
        }
        const conflict = await client.query<{ id: string }>(
          `SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND id <> $2 LIMIT 1`,
          [normalizedValue, userId],
        );
        if (conflict.rows.length > 0) {
          throw new ApiErrorException(
            HttpStatus.CONFLICT,
            'EMAIL_ALREADY_EXISTS',
            'Email is already associated with another account',
          );
        }
      } else {
        if (user.mobile_number === normalizedValue) {
          throw new ApiErrorException(
            HttpStatus.CONFLICT,
            'SAME_MOBILE_NUMBER',
            'New mobile number must be different from your current active mobile number',
          );
        }
        const conflict = await client.query<{ id: string }>(
          `SELECT id FROM users WHERE mobile_number = $1 AND id <> $2 LIMIT 1`,
          [normalizedValue, userId],
        );
        if (conflict.rows.length > 0) {
          throw new ApiErrorException(
            HttpStatus.CONFLICT,
            'MOBILE_NUMBER_ALREADY_EXISTS',
            'Mobile number is already associated with another account',
          );
        }
      }

      const existingRes = await client.query<PendingContactChangeRow>(
        `SELECT id, user_id, channel, new_value, otp_hash, expires_at, attempts, resend_count, last_sent_at, status
         FROM contact_change_requests
         WHERE user_id = $1 AND channel = $2 AND status = 'PENDING'
         FOR UPDATE`,
        [userId, channel],
      );

      const existing = existingRes.rows[0];
      let nextResendCount = 0;

      if (existing) {
        const lastSentMs = new Date(existing.last_sent_at).getTime();
        const elapsedSeconds = (Date.now() - lastSentMs) / 1000;
        if (elapsedSeconds < this.config.resendCooldownSeconds) {
          const retryAfterSeconds = Math.max(
            1,
            Math.ceil(this.config.resendCooldownSeconds - elapsedSeconds),
          );
          throw new ApiErrorException(
            HttpStatus.TOO_MANY_REQUESTS,
            'OTP_RESEND_COOLDOWN',
            `Please wait ${retryAfterSeconds} seconds before requesting another OTP`,
          );
        }

        nextResendCount = existing.resend_count + 1;

        await client.query(
          `UPDATE contact_change_requests
           SET status = 'INVALIDATED', updated_at = NOW()
           WHERE id = $1`,
          [existing.id],
        );
      }

      await client.query(
        `INSERT INTO contact_change_requests
           (id, user_id, channel, new_value, otp_hash, expires_at, attempts, resend_count, last_sent_at, status)
         VALUES ($1, $2, $3, $4, $5, $6, 0, $7, NOW(), 'PENDING')`,
        [
          randomUUID(),
          userId,
          channel,
          normalizedValue,
          otpHash,
          expiresAt,
          nextResendCount,
        ],
      );
    });

    return { otp, expiresAt };
  }

  private async verifyPendingRequest(
    userId: string,
    channel: ContactChangeChannel,
    rawOtp: string,
    correlationId: string,
  ): Promise<{ newValue: string; verifiedAt: string }> {
    const trimmedOtp = rawOtp.trim();

    try {
      const outcome = await this.databaseService.withTransaction<
        | { ok: true; newValue: string; verifiedAt: string }
        | { ok: false; status: HttpStatus; code: string; message: string }
      >(async (client) => {
        const userRes = await client.query<LockedUserRow>(
          `SELECT id, email, mobile_number, status
           FROM users
           WHERE id = $1 AND deleted_at IS NULL
           FOR UPDATE`,
          [userId],
        );
        const user = userRes.rows[0];
        if (!user) {
          throw new ApiErrorException(
            HttpStatus.NOT_FOUND,
            'USER_NOT_FOUND',
            'Authenticated user profile was not found',
          );
        }
        if (user.status !== 'ACTIVE') {
          throw new ApiErrorException(
            HttpStatus.CONFLICT,
            'ACCOUNT_NOT_ACTIVE',
            'Account must be ACTIVE to verify contact details',
          );
        }

        const pendingRes = await client.query<PendingContactChangeRow>(
          `SELECT id, user_id, channel, new_value, otp_hash, expires_at, attempts, resend_count, last_sent_at, status
           FROM contact_change_requests
           WHERE user_id = $1 AND channel = $2 AND status = 'PENDING'
           FOR UPDATE`,
          [userId, channel],
        );
        const pending = pendingRes.rows[0];
        if (!pending) {
          throw new ApiErrorException(
            HttpStatus.NOT_FOUND,
            'CONTACT_CHANGE_NOT_FOUND',
            `No pending ${channel} change request found`,
          );
        }

        const now = new Date();
        if (new Date(pending.expires_at).getTime() <= now.getTime()) {
          await client.query(
            `UPDATE contact_change_requests
             SET status = 'INVALIDATED', updated_at = NOW()
             WHERE id = $1`,
            [pending.id],
          );
          return {
            ok: false,
            status: HttpStatus.BAD_REQUEST,
            code: 'OTP_EXPIRED',
            message: `${channel === 'email' ? 'Email' : 'Mobile'} verification OTP has expired`,
          };
        }

        if (pending.attempts >= this.config.maxVerifyAttempts) {
          return {
            ok: false,
            status: HttpStatus.TOO_MANY_REQUESTS,
            code: 'OTP_MAX_ATTEMPTS_EXCEEDED',
            message: `Maximum ${channel} OTP verification attempts exceeded; please request a new OTP`,
          };
        }

        if (
          !this.verifyOtpHash(
            pending.otp_hash,
            userId,
            channel,
            pending.new_value,
            trimmedOtp,
          )
        ) {
          await client.query(
            `UPDATE contact_change_requests
             SET attempts = attempts + 1, updated_at = NOW()
             WHERE id = $1`,
            [pending.id],
          );
          return {
            ok: false,
            status: HttpStatus.BAD_REQUEST,
            code: 'INVALID_OTP',
            message: `Invalid ${channel} verification OTP`,
          };
        }

        if (channel === 'email') {
          const conflict = await client.query<{ id: string }>(
            `SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND id <> $2 LIMIT 1`,
            [pending.new_value, userId],
          );
          if (conflict.rows.length > 0) {
            throw new ApiErrorException(
              HttpStatus.CONFLICT,
              'EMAIL_ALREADY_EXISTS',
              'Email is already associated with another account',
            );
          }

          await client.query(
            `UPDATE users
             SET email = $1,
                 email_verified = TRUE,
                 email_verified_at = $2,
                 updated_at = $2
             WHERE id = $3`,
            [pending.new_value, now, userId],
          );
        } else {
          const conflict = await client.query<{ id: string }>(
            `SELECT id FROM users WHERE mobile_number = $1 AND id <> $2 LIMIT 1`,
            [pending.new_value, userId],
          );
          if (conflict.rows.length > 0) {
            throw new ApiErrorException(
              HttpStatus.CONFLICT,
              'MOBILE_NUMBER_ALREADY_EXISTS',
              'Mobile number is already associated with another account',
            );
          }

          await client.query(
            `UPDATE users
             SET mobile_number = $1,
                 mobile_verified = TRUE,
                 mobile_verified_at = $2,
                 updated_at = $2
             WHERE id = $3`,
            [pending.new_value, now, userId],
          );
        }

        await client.query(
          `UPDATE contact_change_requests
           SET status = 'VERIFIED',
               verified_at = $1,
               updated_at = $1
           WHERE id = $2`,
          [now, pending.id],
        );

        const verifiedAtIso = now.toISOString();
        if (channel === 'email') {
          const eventId = randomUUID();
          await this.outboxService.enqueue(client, {
            eventType: AUTH_EMAIL_UPDATED_EVENT,
            aggregateId: userId,
            correlationId,
            payload: {
              eventId,
              userId,
              newEmail: pending.new_value,
              occurredAt: verifiedAtIso,
              correlationId,
            },
          });
        }

        return {
          ok: true,
          newValue: pending.new_value,
          verifiedAt: verifiedAtIso,
        };
      });

      if (!outcome.ok) {
        throw new ApiErrorException(
          outcome.status,
          outcome.code,
          outcome.message,
        );
      }

      return {
        newValue: outcome.newValue,
        verifiedAt: outcome.verifiedAt,
      };
    } catch (error) {
      if (error instanceof ApiErrorException) {
        throw error;
      }
      const driverError = (
        error as { driverError?: { code?: string; constraint?: string } }
      )?.driverError;
      if (driverError?.code === '23505') {
        if (
          driverError.constraint === 'users_email_key' ||
          driverError.constraint === 'uq_users_email_lower'
        ) {
          throw new ApiErrorException(
            HttpStatus.CONFLICT,
            'EMAIL_ALREADY_EXISTS',
            'Email is already associated with another account',
          );
        }
        if (driverError.constraint === 'uq_users_mobile_number') {
          throw new ApiErrorException(
            HttpStatus.CONFLICT,
            'MOBILE_NUMBER_ALREADY_EXISTS',
            'Mobile number is already associated with another account',
          );
        }
      }
      throw error;
    }
  }
}
