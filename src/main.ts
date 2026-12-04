import 'dotenv/config';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { MicroserviceOptions, Transport } from '@nestjs/microservices';
import * as amqp from 'amqplib';
import { AppModule } from './app.module';

const USER_DLX_NAME = 'user_dlx';
const USER_DLQ_NAME = 'user_dlq';
const USER_QUEUE_NAME = 'user_queue';

/**
 * Ensures the Dead Letter Exchange and Dead Letter Queue exist before NestJS binds `user_queue`.
 */
async function setupUserDeadLetterTopology(rabbitUrl: string, logger: Logger) {
  const connection = await amqp.connect(rabbitUrl);
  try {
    const channel = await connection.createChannel();
    await channel.assertExchange(USER_DLX_NAME, 'direct', { durable: true });
    await channel.assertQueue(USER_DLQ_NAME, { durable: true });
    await channel.bindQueue(USER_DLQ_NAME, USER_DLX_NAME, USER_DLQ_NAME);
    await channel.close();
    logger.log(
      `Dead-letter topology ready (${USER_DLX_NAME} -> ${USER_DLQ_NAME})`,
    );
  } finally {
    await connection.close();
  }
}

async function bootstrap() {
  const logger = new Logger('UserService');
  const rabbitUrl =
    process.env.RABBITMQ_URL || 'amqp://guest:guest@localhost:5672';

  await setupUserDeadLetterTopology(rabbitUrl, logger);

  const app = await NestFactory.create(AppModule);

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  app.connectMicroservice<MicroserviceOptions>({
    transport: Transport.RMQ,
    options: {
      urls: [rabbitUrl],
      queue: USER_QUEUE_NAME,
      noAck: false,
      queueOptions: {
        durable: true,
        arguments: {
          'x-dead-letter-exchange': USER_DLX_NAME,
          'x-dead-letter-routing-key': USER_DLQ_NAME,
        },
      },
    },
  });

  await app.startAllMicroservices();
  const port = Number(process.env.PORT) || 3000;
  await app.listen(port);
  logger.log(
    `User service listening on HTTP port ${port} and RabbitMQ queue "${USER_QUEUE_NAME}"`,
  );
}

bootstrap();
