import {
  Controller,
  Get,
  INestApplication,
  Req,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as request from 'supertest';
import {
  REDIS_CLIENT,
  RedisDenylistClient,
  RevocationService,
} from '../revocation/revocation.service';
import { SessionRevokedConsumer } from '../revocation/session-revoked.consumer';
import { AuthenticatedRequest, JwtAuthGuard } from './jwt-auth.guard';
import {
  JWT_ALGORITHM,
  JWT_DEFAULT_AUDIENCE,
  JWT_DEFAULT_ISSUER,
  JwtAuthService,
} from './jwt.service';

class InMemoryRedis implements RedisDenylistClient {
  store = new Map<string, { value: string; expiresAt: number }>();
  shouldThrow = false;

  async set(
    key: string,
    value: string,
    _expiryMode: 'EX',
    ttlSeconds: number,
  ): Promise<'OK'> {
    if (this.shouldThrow) {
      throw new Error('Redis connection lost');
    }
    if (ttlSeconds <= 0) {
      throw new Error('ERR invalid expire time');
    }
    this.store.set(key, {
      value,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
    return 'OK';
  }

  async exists(key: string): Promise<number> {
    if (this.shouldThrow) {
      throw new Error('Redis connection lost');
    }
    const entry = this.store.get(key);
    if (!entry) return 0;
    if (entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return 0;
    }
    return 1;
  }
}

@Controller('test-protected')
class DummyProtectedController {
  @UseGuards(JwtAuthGuard)
  @Get('me')
  me(@Req() req: AuthenticatedRequest) {
    return req.user;
  }
}

describe('User Service JWT Revocation & Denylist', () => {
  let app: INestApplication;
  let redis: InMemoryRedis;
  let revocationService: RevocationService;
  let consumer: SessionRevokedConsumer;
  let signerJwt: JwtService;

  beforeAll(async () => {
    redis = new InMemoryRedis();
    const privateKey = readFileSync(
      join(process.cwd(), '..', 'auth_service', 'keys', 'private.pem'),
      'utf8',
    );
    const publicKey = readFileSync(
      join(process.cwd(), 'keys', 'public.pem'),
      'utf8',
    );

    signerJwt = new JwtService({
      privateKey,
      signOptions: {
        algorithm: JWT_ALGORITHM,
        expiresIn: '15m',
        issuer: JWT_DEFAULT_ISSUER,
        audience: JWT_DEFAULT_AUDIENCE,
      },
    });

    const moduleRef = await Test.createTestingModule({
      imports: [
        JwtModule.register({
          publicKey,
          verifyOptions: {
            algorithms: [JWT_ALGORITHM],
            issuer: JWT_DEFAULT_ISSUER,
            audience: JWT_DEFAULT_AUDIENCE,
          },
        }),
      ],
      controllers: [DummyProtectedController],
      providers: [
        { provide: REDIS_CLIENT, useValue: redis },
        RevocationService,
        {
          provide: SessionRevokedConsumer,
          useFactory: (rev: RevocationService) =>
            new SessionRevokedConsumer(rev),
          inject: [RevocationService],
        },
        JwtAuthService,
        JwtAuthGuard,
      ],
    }).compile();

    // Disable RMQ connection in unit test
    process.env.DISABLE_REVOCATION_CONSUMER = '1';
    app = moduleRef.createNestApplication();
    await app.init();

    revocationService = moduleRef.get(RevocationService);
    consumer = moduleRef.get(SessionRevokedConsumer);
  });

  beforeEach(() => {
    redis.store.clear();
    redis.shouldThrow = false;
  });

  afterAll(async () => {
    delete process.env.DISABLE_REVOCATION_CONSUMER;
    await app.close();
  });

  it('allows a valid JWT with an unrevoked sid and rejects once SessionRevoked is consumed', async () => {
    const sid = randomUUID();
    const userId = randomUUID();
    const token = await signerJwt.signAsync({
      sub: userId,
      email: 'alice@example.com',
      sid,
    });

    await request(app.getHttpServer())
      .get('/test-protected/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(200)
      .expect((res) => {
        expect(res.body.sub).toBe(userId);
        expect(res.body.sid).toBe(sid);
      });

    const exp = Math.floor(Date.now() / 1000) + 600;
    const outcome = await consumer.processRawPayload(
      JSON.stringify({ event: 'SessionRevoked', sid, exp }),
    );
    expect(outcome).toBe('ack');

    await request(app.getHttpServer())
      .get('/test-protected/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(401)
      .expect((res) => {
        expect(res.body.message).toBe('Session revoked');
      });
  });

  it('rejects JWTs missing a sid claim with 401', async () => {
    const legacyToken = await signerJwt.signAsync({
      sub: randomUUID(),
      email: 'legacy@example.com',
    });

    await request(app.getHttpServer())
      .get('/test-protected/me')
      .set('Authorization', `Bearer ${legacyToken}`)
      .expect(401);
  });

  it('skips Redis write for already-expired SessionRevoked events without throwing', async () => {
    const sid = randomUUID();
    const expiredAt = Math.floor(Date.now() / 1000) - 30;
    await revocationService.revokeSession(sid, expiredAt);
    expect(redis.store.size).toBe(0);
    expect(await revocationService.isRevoked(sid)).toBe(false);
  });

  it('routes malformed or invalid consumer messages to DLQ and requeues on Redis outages', async () => {
    expect(await consumer.processRawPayload('{bad-json')).toBe('dlq');
    expect(
      await consumer.processRawPayload(
        JSON.stringify({ event: 'Other', sid: randomUUID(), exp: 1999999999 }),
      ),
    ).toBe('dlq');
    expect(
      await consumer.processRawPayload(
        JSON.stringify({ event: 'SessionRevoked', sid: 'not-uuid', exp: 1999999999 }),
      ),
    ).toBe('dlq');

    redis.shouldThrow = true;
    const sid = randomUUID();
    expect(
      await consumer.processRawPayload(
        JSON.stringify({
          event: 'SessionRevoked',
          sid,
          exp: Math.floor(Date.now() / 1000) + 300,
        }),
      ),
    ).toBe('requeue');

    await expect(revocationService.isRevoked(sid)).rejects.toThrow(
      ServiceUnavailableException,
    );
  });
});
