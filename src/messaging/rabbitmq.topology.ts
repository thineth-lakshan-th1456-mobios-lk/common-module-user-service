import { Logger } from '@nestjs/common';
import * as amqp from 'amqplib';

export interface DeadLetterTopologyOptions {
  rabbitUrl: string;
  queueName: string;
  dlxName: string;
  dlqName: string;
  retryQueueName: string;
}

/**
 * Ensures the Dead Letter Exchange/Queue and delayed retry queue exist before NestJS binds the service queue.
 */
export async function setupDeadLetterTopology(
  options: DeadLetterTopologyOptions,
  logger: Logger,
): Promise<void> {
  const { rabbitUrl, queueName, dlxName, dlqName, retryQueueName } = options;
  const connection = await amqp.connect(rabbitUrl);
  try {
    const channel = await connection.createChannel();
    await channel.assertExchange(dlxName, 'direct', { durable: true });
    await channel.assertQueue(dlqName, { durable: true });
    await channel.bindQueue(dlqName, dlxName, dlqName);
    await channel.assertQueue(retryQueueName, {
      durable: true,
      arguments: {
        'x-dead-letter-exchange': '',
        'x-dead-letter-routing-key': queueName,
      },
    });
    await channel.close();
    logger.log(
      `Dead-letter & retry topology ready (${dlxName} -> ${dlqName}, ${retryQueueName} -> ${queueName})`,
    );
  } finally {
    await connection.close();
  }
}
