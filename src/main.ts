import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { MicroserviceOptions, Transport } from '@nestjs/microservices';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import * as amqp from 'amqplib';
import { AppModule } from './app.module';

const USER_QUEUE_NAME = process.env.USER_RMQ_QUEUE || 'user_queue';
const USER_RETRY_QUEUE_NAME = 'user_retry_queue';
const USER_DLX_NAME = 'user_dlx';
const USER_DLQ_NAME = 'user_dlq';

async function setupUserDeadLetterTopology(rabbitUrl: string, logger: Logger) {
  const connection = await amqp.connect(rabbitUrl);
  try {
    const channel = await connection.createChannel();
    await channel.assertExchange(USER_DLX_NAME, 'direct', { durable: true });
    await channel.assertQueue(USER_DLQ_NAME, { durable: true });
    await channel.bindQueue(USER_DLQ_NAME, USER_DLX_NAME, USER_DLQ_NAME);
    await channel.assertQueue(USER_RETRY_QUEUE_NAME, {
      durable: true,
      arguments: {
        'x-dead-letter-exchange': '',
        'x-dead-letter-routing-key': USER_QUEUE_NAME,
      },
    });
    await channel.close();
    logger.log(
      `User dead-letter & retry topology ready (${USER_DLX_NAME} -> ${USER_DLQ_NAME}, ${USER_RETRY_QUEUE_NAME} -> ${USER_QUEUE_NAME})`,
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

  if (process.env.NODE_ENV !== 'production') {
    const config = new DocumentBuilder()
      .setTitle('MOBIOS User Service API')
      .setDescription(
        'User profile management, account lifecycle Sagas, and paginated search API',
      )
      .setVersion('1.0.0')
      .addBearerAuth()
      .build();

    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('docs', app, document, {
      jsonDocumentUrl: 'docs-json',
    });
  }

  await app.startAllMicroservices();
  const port = Number(process.env.PORT || 3000);
  await app.listen(port);
  logger.log(
    `User service listening on HTTP port ${port} and RabbitMQ queue "${USER_QUEUE_NAME}"`,
  );
}

bootstrap();
