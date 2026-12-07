import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import amqp, {
  AmqpConnectionManager,
  ChannelWrapper,
} from 'amqp-connection-manager';
import type { ConfirmChannel, ConsumeMessage } from 'amqplib';
import { RevocationService } from '../../common/auth/revocation.service';

export const AUTH_EVENTS_EXCHANGE =
  process.env.AUTH_EVENTS_EXCHANGE || 'auth.events';
export const SESSION_REVOKED_ROUTING_KEY = 'session.revoked';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SessionRevokedMessage {
  event: 'SessionRevoked';
  sid: string;
  exp: number;
}

export type MessageProcessOutcome = 'ack' | 'dlq' | 'requeue';

@Injectable()
export class SessionRevokedConsumer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SessionRevokedConsumer.name);
  private readonly serviceName =
    process.env.SERVICE_NAME?.trim() || 'user-service';
  private readonly queueName = `${this.serviceName}.session-revoked`;
  private readonly dlxName = `${this.queueName}.dlx`;
  private readonly dlqName = `${this.queueName}.dlq`;

  private connection: AmqpConnectionManager | null = null;
  private channel: ChannelWrapper | null = null;

  constructor(private readonly revocationService: RevocationService) {}

  async onModuleInit(): Promise<void> {
    if (process.env.DISABLE_REVOCATION_CONSUMER === '1') {
      return;
    }

    const rabbitUrl =
      process.env.RABBITMQ_URL || 'amqp://guest:guest@localhost:5672';

    this.connection = amqp.connect([rabbitUrl]);
    this.connection.on('connect', () => {
      this.logger.log(
        `Connected revocation consumer to RabbitMQ queue "${this.queueName}"`,
      );
    });
    this.connection.on('disconnect', (params) => {
      this.logger.warn(
        `Revocation consumer disconnected from RabbitMQ: ${params?.err?.message ?? 'unknown reason'}`,
      );
    });

    this.channel = this.connection.createChannel({
      json: false,
      setup: async (ch: ConfirmChannel) => {
        await ch.assertExchange(AUTH_EVENTS_EXCHANGE, 'topic', {
          durable: true,
        });
        await ch.assertExchange(this.dlxName, 'direct', { durable: true });
        await ch.assertQueue(this.dlqName, { durable: true });
        await ch.bindQueue(this.dlqName, this.dlxName, this.dlqName);

        await ch.assertQueue(this.queueName, {
          durable: true,
          arguments: {
            'x-dead-letter-exchange': this.dlxName,
            'x-dead-letter-routing-key': this.dlqName,
          },
        });
        await ch.bindQueue(
          this.queueName,
          AUTH_EVENTS_EXCHANGE,
          SESSION_REVOKED_ROUTING_KEY,
        );
      },
    });

    await this.channel.consume(
      this.queueName,
      (msg: ConsumeMessage) => {
        void this.onMessage(msg);
      },
      { noAck: false, prefetch: 10 },
    );
  }

  async onModuleDestroy(): Promise<void> {
    if (this.channel) {
      await this.channel.close().catch(() => undefined);
      this.channel = null;
    }
    if (this.connection) {
      await this.connection.close().catch(() => undefined);
      this.connection = null;
    }
  }

  private async onMessage(msg: ConsumeMessage): Promise<void> {
    const outcome = await this.processRawPayload(msg.content.toString('utf8'));
    if (!this.channel) {
      return;
    }

    if (outcome === 'ack') {
      this.channel.ack(msg);
      return;
    }

    if (outcome === 'dlq') {
      this.channel.nack(msg, false, false);
      return;
    }

    setTimeout(() => {
      this.channel?.nack(msg, false, true);
    }, 250);
  }

  /**
   * Parses, validates, and applies a `SessionRevoked` event to Redis.
   */
  async processRawPayload(rawJson: string): Promise<MessageProcessOutcome> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      this.logger.error(
        'Malformed JSON in SessionRevoked message; sending to DLQ',
      );
      return 'dlq';
    }

    const msg = parsed as Partial<SessionRevokedMessage> | null;
    if (
      !msg ||
      msg.event !== 'SessionRevoked' ||
      typeof msg.sid !== 'string' ||
      !UUID_REGEX.test(msg.sid) ||
      typeof msg.exp !== 'number' ||
      !Number.isFinite(msg.exp)
    ) {
      this.logger.error(
        `Invalid SessionRevoked payload (${rawJson}); sending to DLQ`,
      );
      return 'dlq';
    }

    try {
      await this.revocationService.revokeSession(msg.sid, msg.exp);
      return 'ack';
    } catch (error) {
      this.logger.warn(
        `Failed to record SessionRevoked for ${msg.sid} in Redis (requeuing): ${(error as Error).message}`,
      );
      return 'requeue';
    }
  }
}
