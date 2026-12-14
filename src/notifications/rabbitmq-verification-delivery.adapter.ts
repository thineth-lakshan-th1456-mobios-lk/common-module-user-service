import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { DatabaseService } from '../database/database.service';
import {
  NOTIFICATION_QUEUE_NAME,
  OutboxService,
  USER_EMAIL_OTP_EVENT,
  USER_MOBILE_OTP_EVENT,
} from '../messaging/outbox/outbox.service';
import {
  EmailVerificationDispatchInput,
  MobileOtpDispatchInput,
  VerificationDeliveryPort,
} from './verification-delivery.interface';

@Injectable()
export class RabbitMqVerificationDeliveryAdapter implements VerificationDeliveryPort {
  private readonly logger = new Logger(
    RabbitMqVerificationDeliveryAdapter.name,
  );

  constructor(
    private readonly db: DatabaseService,
    private readonly outboxService: OutboxService,
  ) {}

  async sendEmailVerification(
    input: EmailVerificationDispatchInput,
  ): Promise<void> {
    const eventId = randomUUID();
    const correlationId = input.correlationId?.trim() || randomUUID();
    const expiresInMinutes = Math.max(
      1,
      Math.round((input.expiresAt.getTime() - Date.now()) / 60_000),
    );
    const idempotencyKey =
      input.idempotencyKey?.trim() || `email-otp:${input.userId}:${eventId}`;

    const envelope = {
      eventId,
      eventType: USER_EMAIL_OTP_EVENT,
      version: '1.0',
      timestamp: new Date().toISOString(),
      producer: 'user-service',
      correlationId,
      causationId: randomUUID(),
      idempotencyKey,
      payload: {
        userId: input.userId,
        channel: 'EMAIL' as const,
        to: input.toEmail,
        otp: input.otp,
        purpose: 'account verification',
        ...(input.recipientName ? { recipientName: input.recipientName } : {}),
        expiresInMinutes,
        expiresAt: input.expiresAt.toISOString(),
      },
    };

    const params = {
      eventType: USER_EMAIL_OTP_EVENT,
      routingTarget: `queue:${NOTIFICATION_QUEUE_NAME}`,
      payload: envelope as unknown as Record<string, unknown>,
      correlationId,
      aggregateId: input.userId,
    };

    if (input.transactionManager) {
      await this.outboxService.enqueueWithManager(
        input.transactionManager,
        params,
      );
    } else {
      await this.db.withTransaction(async (client) => {
        await this.outboxService.enqueue(client, params);
      });
      void this.outboxService.triggerImmediateFlush();
    }

    // Never log plaintext OTP codes.
    this.logger.log(
      `[correlationId=${correlationId}] Queued ${USER_EMAIL_OTP_EVENT} for user=${input.userId} expiresAt=${input.expiresAt.toISOString()}`,
    );
  }

  async sendMobileOtp(input: MobileOtpDispatchInput): Promise<void> {
    const eventId = randomUUID();
    const correlationId = input.correlationId?.trim() || randomUUID();
    const expiresInMinutes = Math.max(
      1,
      Math.round((input.expiresAt.getTime() - Date.now()) / 60_000),
    );
    const idempotencyKey =
      input.idempotencyKey?.trim() || `mobile-otp:${input.userId}:${eventId}`;

    const envelope = {
      eventId,
      eventType: USER_MOBILE_OTP_EVENT,
      version: '1.0',
      timestamp: new Date().toISOString(),
      producer: 'user-service',
      correlationId,
      causationId: randomUUID(),
      idempotencyKey,
      payload: {
        userId: input.userId,
        channel: 'SMS' as const,
        to: input.toMobileNumber,
        otp: input.otp,
        expiresInMinutes,
        expiresAt: input.expiresAt.toISOString(),
      },
    };

    const params = {
      eventType: USER_MOBILE_OTP_EVENT,
      routingTarget: `queue:${NOTIFICATION_QUEUE_NAME}`,
      payload: envelope as unknown as Record<string, unknown>,
      correlationId,
      aggregateId: input.userId,
    };

    if (input.transactionManager) {
      await this.outboxService.enqueueWithManager(
        input.transactionManager,
        params,
      );
    } else {
      await this.db.withTransaction(async (client) => {
        await this.outboxService.enqueue(client, params);
      });
      void this.outboxService.triggerImmediateFlush();
    }

    // Never log plaintext OTP codes.
    this.logger.log(
      `[correlationId=${correlationId}] Queued ${USER_MOBILE_OTP_EVENT} for user=${input.userId} expiresAt=${input.expiresAt.toISOString()}`,
    );
  }
}
