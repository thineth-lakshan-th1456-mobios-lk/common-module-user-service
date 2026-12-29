import {
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { createHash, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { ApiErrorException } from '../common/errors/api-error.exception';
import {
  AccountVerificationConfig,
  VerificationChannel,
} from '../config/account-verification.config';
import { UserEntity } from '../database/entities';
import { VerificationStatusDataDto } from '../dto/account-verification.dto';
import { OutboxService } from '../messaging/outbox/outbox.service';
import {
  VERIFICATION_DELIVERY,
  VerificationDeliveryPort,
} from '../notifications/verification-delivery.interface';

export const AUTH_EMAIL_VERIFIED_EVENT = 'auth.account.email_verified.v1';

export const SOCIAL_OAUTH_AUTO_VERIFY_PROVIDERS = [
  'google',
  'apple',
  'facebook',
] as const;

export interface PreparedRegistrationVerification {
  fields: Partial<UserEntity>;
  emailDispatch?: {
    userId: string;
    toEmail: string;
    otp: string;
    expiresAt: Date;
    idempotencyKey?: string;
  };
  mobileDispatch?: {
    userId: string;
    toMobileNumber: string;
    otp: string;
    expiresAt: Date;
    idempotencyKey?: string;
  };
}

@Injectable()
export class AccountVerificationService {
  private readonly logger = new Logger(AccountVerificationService.name);

  constructor(
    private readonly config: AccountVerificationConfig,
    @InjectRepository(UserEntity)
    private readonly userRepo: Repository<UserEntity>,
    @InjectDataSource()
    private readonly dataSource: DataSource,
    @Inject(VERIFICATION_DELIVERY)
    private readonly delivery: VerificationDeliveryPort,
    @Optional()
    private readonly outboxService?: OutboxService,
  ) {}

  static hashSecret(raw: string): string {
    return createHash('sha256').update(raw, 'utf8').digest('hex');
  }

  static constantTimeHashEquals(
    expectedHex: string | null | undefined,
    candidateRaw: string,
  ): boolean {
    if (!expectedHex) {
      return false;
    }
    const candidateHex = AccountVerificationService.hashSecret(candidateRaw);
    const a = Buffer.from(expectedHex, 'hex');
    const b = Buffer.from(candidateHex, 'hex');
    if (a.length === 0 || a.length !== b.length) {
      return false;
    }
    return timingSafeEqual(a, b);
  }

  private generateOtp(): string {
    return String(randomInt(100000, 1000000));
  }

  getRequiredChannels(params: {
    registrationChannel: string | null;
    hasMobileNumber: boolean;
  }): VerificationChannel[] {
    if (!this.config.enabled) {
      return [];
    }

    const channel = params.registrationChannel?.trim().toLowerCase() ?? 'email';
    if (
      (SOCIAL_OAUTH_AUTO_VERIFY_PROVIDERS as readonly string[]).includes(
        channel,
      )
    ) {
      return [];
    }

    const required: VerificationChannel[] = [];
    const bothConfigured =
      this.config.types.includes('email') &&
      this.config.types.includes('mobile');

    if (this.config.types.includes('email')) {
      if (bothConfigured || channel === 'email') {
        required.push('email');
      }
    }

    if (this.config.types.includes('mobile') && params.hasMobileNumber) {
      if (bothConfigured || channel === 'mobile') {
        required.push('mobile');
      }
    }

    return required;
  }

  prepareRegistrationVerification(params: {
    userId: string;
    email: string;
    mobileNumber: string | null;
    registrationChannel: 'email' | 'mobile';
  }): PreparedRegistrationVerification {
    const now = new Date();
    const required = this.getRequiredChannels({
      registrationChannel: params.registrationChannel,
      hasMobileNumber: Boolean(params.mobileNumber),
    });

    if (required.length === 0) {
      return {
        fields: {
          registrationChannel: params.registrationChannel,
          emailVerified: true,
          emailVerifiedAt: now,
          mobileVerified: Boolean(params.mobileNumber),
          mobileVerifiedAt: params.mobileNumber ? now : null,
          accountVerified: true,
          accountVerifiedAt: now,
          emailOtpHash: null,
          emailOtpExpiresAt: null,
          emailOtpAttempts: 0,
          emailOtpResendCount: 0,
          emailOtpLastSentAt: null,
          mobileOtpHash: null,
          mobileOtpExpiresAt: null,
          mobileOtpAttempts: 0,
          mobileOtpResendCount: 0,
          mobileOtpLastSentAt: null,
        },
      };
    }

    const needsEmail = required.includes('email');
    const needsMobile = required.includes('mobile');

    let emailDispatch: PreparedRegistrationVerification['emailDispatch'];
    let mobileDispatch: PreparedRegistrationVerification['mobileDispatch'];

    const fields: Partial<UserEntity> = {
      registrationChannel: params.registrationChannel,
      emailVerified: !needsEmail,
      emailVerifiedAt: needsEmail ? null : now,
      mobileVerified: needsMobile ? false : Boolean(params.mobileNumber),
      mobileVerifiedAt: !needsMobile && params.mobileNumber ? now : null,
      accountVerified: false,
      accountVerifiedAt: null,
      emailOtpAttempts: 0,
      emailOtpResendCount: 0,
      mobileOtpAttempts: 0,
      mobileOtpResendCount: 0,
    };

    if (needsEmail) {
      const otp = this.generateOtp();
      const expiresAt = new Date(
        now.getTime() + this.config.emailOtpTtlSeconds * 1000,
      );
      fields.emailOtpHash = AccountVerificationService.hashSecret(otp);
      fields.emailOtpExpiresAt = expiresAt;
      fields.emailOtpLastSentAt = now;
      emailDispatch = {
        userId: params.userId,
        toEmail: params.email,
        otp,
        expiresAt,
        idempotencyKey: `email-otp:${params.userId}:${now.getTime()}`,
      };
    }

    if (needsMobile && params.mobileNumber) {
      const otp = this.generateOtp();
      const expiresAt = new Date(
        now.getTime() + this.config.mobileOtpTtlSeconds * 1000,
      );
      fields.mobileOtpHash = AccountVerificationService.hashSecret(otp);
      fields.mobileOtpExpiresAt = expiresAt;
      fields.mobileOtpLastSentAt = now;
      mobileDispatch = {
        userId: params.userId,
        toMobileNumber: params.mobileNumber,
        otp,
        expiresAt,
        idempotencyKey: `mobile-otp:${params.userId}:${now.getTime()}`,
      };
    }

    return { fields, emailDispatch, mobileDispatch };
  }

  prepareOAuthAutoVerification(provider?: string): Partial<UserEntity> {
    const now = new Date();
    const normalized = provider?.trim().toLowerCase() || 'google';
    return {
      registrationChannel: normalized,
      emailVerified: true,
      emailVerifiedAt: now,
      mobileVerified: false,
      mobileVerifiedAt: null,
      accountVerified: true,
      accountVerifiedAt: now,
      emailOtpHash: null,
      emailOtpExpiresAt: null,
      emailOtpAttempts: 0,
      emailOtpResendCount: 0,
      emailOtpLastSentAt: null,
      mobileOtpHash: null,
      mobileOtpExpiresAt: null,
      mobileOtpAttempts: 0,
      mobileOtpResendCount: 0,
      mobileOtpLastSentAt: null,
    };
  }

  async dispatchPrepared(
    prepared: PreparedRegistrationVerification,
    correlationId?: string,
    transactionManager?: EntityManager,
    recipientName?: string,
  ): Promise<void> {
    if (prepared.emailDispatch) {
      await this.delivery.sendEmailVerification({
        ...prepared.emailDispatch,
        ...(recipientName ? { recipientName } : {}),
        ...(correlationId ? { correlationId } : {}),
        ...(transactionManager ? { transactionManager } : {}),
      });
    }
    if (prepared.mobileDispatch) {
      await this.delivery.sendMobileOtp({
        ...prepared.mobileDispatch,
        ...(correlationId ? { correlationId } : {}),
        ...(transactionManager ? { transactionManager } : {}),
      });
    }
  }

  async getVerificationStatus(
    userId: string,
  ): Promise<VerificationStatusDataDto> {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) {
      throw new ApiErrorException(
        HttpStatus.NOT_FOUND,
        'USER_NOT_FOUND',
        'Authenticated user profile was not found',
      );
    }

    return this.toStatusDto(user);
  }

  async verifyEmail(
    userId: string,
    rawOtp: string,
    correlationId: string,
  ): Promise<VerificationStatusDataDto> {
    return this.verifyChannelOtp(userId, 'email', rawOtp, correlationId);
  }

  async verifyMobile(
    userId: string,
    rawOtp: string,
    correlationId: string,
  ): Promise<VerificationStatusDataDto> {
    return this.verifyChannelOtp(userId, 'mobile', rawOtp, correlationId);
  }

  private async verifyChannelOtp(
    userId: string,
    channel: VerificationChannel,
    rawOtp: string,
    correlationId: string,
  ): Promise<VerificationStatusDataDto> {
    const updated = await this.dataSource.transaction(async (manager) => {
      const user = await this.lockActiveUser(manager, userId);

      const isEmail = channel === 'email';
      const alreadyVerified = isEmail
        ? user.emailVerified
        : user.mobileVerified;
      if (alreadyVerified) {
        throw new ApiErrorException(
          HttpStatus.CONFLICT,
          isEmail ? 'EMAIL_ALREADY_VERIFIED' : 'MOBILE_ALREADY_VERIFIED',
          isEmail
            ? 'Email is already verified'
            : 'Mobile number is already verified',
        );
      }

      const attempts = isEmail ? user.emailOtpAttempts : user.mobileOtpAttempts;
      if (attempts >= this.config.maxVerifyAttempts) {
        throw new ApiErrorException(
          HttpStatus.TOO_MANY_REQUESTS,
          'VERIFICATION_ATTEMPTS_EXCEEDED',
          `Maximum ${channel} verification attempts exceeded. Please request a new OTP.`,
        );
      }

      const otpHash = isEmail ? user.emailOtpHash : user.mobileOtpHash;
      const expiresAt = isEmail
        ? user.emailOtpExpiresAt
        : user.mobileOtpExpiresAt;
      if (!otpHash || !expiresAt) {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'VERIFICATION_OTP_INVALID',
          `No active ${channel} verification OTP found`,
        );
      }

      const now = new Date();
      if (expiresAt.getTime() <= now.getTime()) {
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'VERIFICATION_OTP_EXPIRED',
          isEmail
            ? 'Email verification OTP has expired'
            : 'Mobile verification OTP has expired',
        );
      }

      if (!AccountVerificationService.constantTimeHashEquals(otpHash, rawOtp)) {
        if (isEmail) {
          user.emailOtpAttempts += 1;
        } else {
          user.mobileOtpAttempts += 1;
        }
        await manager.save(UserEntity, user);
        throw new ApiErrorException(
          HttpStatus.BAD_REQUEST,
          'VERIFICATION_OTP_INVALID',
          isEmail
            ? 'Invalid email verification OTP'
            : 'Invalid mobile verification OTP',
        );
      }

      if (isEmail) {
        user.emailVerified = true;
        user.emailVerifiedAt = now;
        user.emailOtpHash = null;
        user.emailOtpExpiresAt = null;
        user.emailOtpAttempts = 0;
      } else {
        user.mobileVerified = true;
        user.mobileVerifiedAt = now;
        user.mobileOtpHash = null;
        user.mobileOtpExpiresAt = null;
        user.mobileOtpAttempts = 0;
      }

      this.recomputeAccountVerified(user, now);
      const saved = await manager.save(UserEntity, user);

      if (isEmail && this.outboxService) {
        const eventId = randomUUID();
        await this.outboxService.enqueueWithManager(manager, {
          eventType: AUTH_EMAIL_VERIFIED_EVENT,
          aggregateId: saved.id,
          correlationId,
          payload: {
            eventId,
            userId: saved.id,
            email: saved.email,
            verifiedAt: now.toISOString(),
            correlationId,
          },
        });
      }

      return saved;
    });

    if (channel === 'email') {
      void this.outboxService?.triggerImmediateFlush();
    }

    this.logger.log(
      `[correlationId=${correlationId}] ${channel === 'email' ? 'Email' : 'Mobile'} verified for user=${updated.id} accountVerified=${updated.accountVerified}`,
    );

    return this.toStatusDto(updated);
  }

  async resendVerification(
    userId: string,
    channel: VerificationChannel,
    correlationId: string,
  ): Promise<{ channel: VerificationChannel; expiresAt: string }> {
    if (!this.config.enabled) {
      throw new ApiErrorException(
        HttpStatus.CONFLICT,
        'VERIFICATION_DISABLED',
        'Account verification is currently disabled',
      );
    }

    if (!this.config.types.includes(channel)) {
      throw new ApiErrorException(
        HttpStatus.BAD_REQUEST,
        'VERIFICATION_CHANNEL_NOT_ENABLED',
        `Verification channel "${channel}" is not enabled`,
      );
    }

    let emailDispatch: PreparedRegistrationVerification['emailDispatch'];
    let mobileDispatch: PreparedRegistrationVerification['mobileDispatch'];
    let expiresAt!: Date;

    await this.dataSource.transaction(async (manager) => {
      const user = await this.lockActiveUser(manager, userId);
      const now = new Date();

      if (channel === 'email') {
        if (user.emailVerified) {
          throw new ApiErrorException(
            HttpStatus.CONFLICT,
            'EMAIL_ALREADY_VERIFIED',
            'Email is already verified',
          );
        }
        if (user.emailOtpResendCount >= this.config.maxResendAttempts) {
          throw new ApiErrorException(
            HttpStatus.TOO_MANY_REQUESTS,
            'VERIFICATION_RESEND_LIMIT_EXCEEDED',
            'Maximum email verification resend attempts exceeded',
          );
        }
        this.assertResendCooldown(user.emailOtpLastSentAt, now);

        const otp = this.generateOtp();
        expiresAt = new Date(
          now.getTime() + this.config.emailOtpTtlSeconds * 1000,
        );
        user.emailOtpHash = AccountVerificationService.hashSecret(otp);
        user.emailOtpExpiresAt = expiresAt;
        user.emailOtpAttempts = 0;
        user.emailOtpResendCount += 1;
        user.emailOtpLastSentAt = now;
        await manager.save(UserEntity, user);

        emailDispatch = {
          userId: user.id,
          toEmail: user.email,
          otp,
          expiresAt,
          idempotencyKey: `email-otp:${user.id}:resend:${user.emailOtpResendCount}:${now.getTime()}`,
        };
      } else {
        if (user.mobileVerified) {
          throw new ApiErrorException(
            HttpStatus.CONFLICT,
            'MOBILE_ALREADY_VERIFIED',
            'Mobile number is already verified',
          );
        }
        if (!user.mobileNumber) {
          throw new ApiErrorException(
            HttpStatus.BAD_REQUEST,
            'MOBILE_NUMBER_MISSING',
            'No mobile number is registered on this account',
          );
        }
        if (user.mobileOtpResendCount >= this.config.maxResendAttempts) {
          throw new ApiErrorException(
            HttpStatus.TOO_MANY_REQUESTS,
            'VERIFICATION_RESEND_LIMIT_EXCEEDED',
            'Maximum mobile verification resend attempts exceeded',
          );
        }
        this.assertResendCooldown(user.mobileOtpLastSentAt, now);

        const otp = this.generateOtp();
        expiresAt = new Date(
          now.getTime() + this.config.mobileOtpTtlSeconds * 1000,
        );
        user.mobileOtpHash = AccountVerificationService.hashSecret(otp);
        user.mobileOtpExpiresAt = expiresAt;
        user.mobileOtpAttempts = 0;
        user.mobileOtpResendCount += 1;
        user.mobileOtpLastSentAt = now;
        await manager.save(UserEntity, user);

        mobileDispatch = {
          userId: user.id,
          toMobileNumber: user.mobileNumber,
          otp,
          expiresAt,
          idempotencyKey: `mobile-otp:${user.id}:resend:${user.mobileOtpResendCount}:${now.getTime()}`,
        };
      }

      await this.dispatchPrepared(
        { fields: {}, emailDispatch, mobileDispatch },
        correlationId,
        manager,
        user.name,
      );
    });

    void this.outboxService?.triggerImmediateFlush();

    return {
      channel,
      expiresAt: expiresAt.toISOString(),
    };
  }

  private async lockActiveUser(
    manager: EntityManager,
    userId: string,
  ): Promise<UserEntity> {
    const user = await manager
      .getRepository(UserEntity)
      .createQueryBuilder('u')
      .setLock('pessimistic_write')
      .where('u.id = :userId', { userId })
      .getOne();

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
        'INVALID_ACCOUNT_STATE',
        `Verification cannot proceed when account status is ${user.status}`,
      );
    }

    return user;
  }

  private assertResendCooldown(lastSentAt: Date | null, now: Date): void {
    if (!lastSentAt) {
      return;
    }
    const elapsedMs = now.getTime() - lastSentAt.getTime();
    const cooldownMs = this.config.resendCooldownSeconds * 1000;
    if (elapsedMs < cooldownMs) {
      const retryAfterSeconds = Math.ceil((cooldownMs - elapsedMs) / 1000);
      throw new ApiErrorException(
        HttpStatus.TOO_MANY_REQUESTS,
        'VERIFICATION_RESEND_COOLDOWN',
        `Please wait ${retryAfterSeconds} seconds before requesting a new verification code`,
      );
    }
  }

  private recomputeAccountVerified(user: UserEntity, now: Date): void {
    const required = this.getRequiredChannels({
      registrationChannel: user.registrationChannel,
      hasMobileNumber: Boolean(user.mobileNumber),
    });

    const emailOk = !required.includes('email') || user.emailVerified;
    const mobileOk = !required.includes('mobile') || user.mobileVerified;
    const allOk = emailOk && mobileOk;

    user.accountVerified = allOk;
    if (allOk && !user.accountVerifiedAt) {
      user.accountVerifiedAt = now;
    }
  }

  private toStatusDto(user: UserEntity): VerificationStatusDataDto {
    const requiredChannels = this.getRequiredChannels({
      registrationChannel: user.registrationChannel,
      hasMobileNumber: Boolean(user.mobileNumber),
    });

    return {
      userId: user.id,
      registrationChannel: user.registrationChannel ?? null,
      emailVerified: user.emailVerified,
      emailVerifiedAt: user.emailVerifiedAt
        ? user.emailVerifiedAt.toISOString()
        : null,
      mobileVerified: user.mobileVerified,
      mobileVerifiedAt: user.mobileVerifiedAt
        ? user.mobileVerifiedAt.toISOString()
        : null,
      accountVerified: user.accountVerified,
      accountVerifiedAt: user.accountVerifiedAt
        ? user.accountVerifiedAt.toISOString()
        : null,
      requiredChannels,
    };
  }
}
