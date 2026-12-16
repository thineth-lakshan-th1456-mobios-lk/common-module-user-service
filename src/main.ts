import 'dotenv/config';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory, Reflector } from '@nestjs/core';
import { MicroserviceOptions, Transport } from '@nestjs/microservices';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import { AppModule } from './app.module';
import { ApiExceptionFilter } from './common/filters/api-exception.filter';
import { ResponseEnvelopeInterceptor } from './common/interceptors/response-envelope.interceptor';
import { setupDeadLetterTopology } from './messaging/rabbitmq.topology';

const USER_QUEUE_NAME = process.env.USER_RMQ_QUEUE || 'user_queue';
const USER_RETRY_QUEUE_NAME = 'user_retry_queue';
const USER_DLX_NAME = 'user_dlx';
const USER_DLQ_NAME = 'user_dlq';

async function bootstrap() {
  const logger = new Logger('UserService');
  const rabbitUrl =
    process.env.RABBITMQ_URL || 'amqp://guest:guest@localhost:5672';

  await setupDeadLetterTopology(
    {
      rabbitUrl,
      queueName: USER_QUEUE_NAME,
      dlxName: USER_DLX_NAME,
      dlqName: USER_DLQ_NAME,
      retryQueueName: USER_RETRY_QUEUE_NAME,
    },
    logger,
  );

  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.enableCors({
    origin: true,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
    credentials: true,
  });

  app.set('trust proxy', 1);


  app.use((req: Request, res: Response, next: NextFunction) => {
    const correlationId = req.headers['x-correlation-id'];
    if (typeof correlationId === 'string' && correlationId.trim().length > 0) {
      res.setHeader('X-Correlation-ID', correlationId.trim());
    }
    next();
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new ApiExceptionFilter());
  app.useGlobalInterceptors(
    new ResponseEnvelopeInterceptor(app.get(Reflector)),
  );

  const swaggerConfig = new DocumentBuilder()
    .setTitle('User Service API')
    .setDescription('Event-driven user profile & lifecycle microservice')
    .setVersion('1.0.0')
    .addBearerAuth()
    .build();
  const swaggerDoc = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('docs', app, swaggerDoc);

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
