import { Module } from '@nestjs/common';
import Redis from 'ioredis';
import { REDIS_CLIENT, RevocationService } from './revocation.service';
import { SessionRevokedConsumer } from '../../messaging/consumers/session-revoked.consumer';

@Module({
  providers: [
    {
      provide: REDIS_CLIENT,
      useFactory: () => {
        const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
        return new Redis(redisUrl, {
          maxRetriesPerRequest: 3,
        });
      },
    },
    RevocationService,
    SessionRevokedConsumer,
  ],
  exports: [RevocationService],
})
export class RevocationModule {}
