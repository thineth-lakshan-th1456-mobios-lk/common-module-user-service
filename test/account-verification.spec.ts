import { HttpStatus, INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { of } from 'rxjs';
import request = require('supertest');
import { DataSource } from 'typeorm';
import { ApiErrorException } from '../src/common/errors/api-error.exception';
import { ApiExceptionFilter } from '../src/common/filters/api-exception.filter';
import {
  AuthenticatedRequest,
  JwtAuthGuard,
} from '../src/common/guards/jwt-auth.guard';
import { ResponseEnvelopeInterceptor } from '../src/common/interceptors/response-envelope.interceptor';
import { AccountVerificationConfig } from '../src/config/account-verification.config';
import { UsersVerificationController } from '../src/controllers/users-verification.controller';
import { DatabaseService } from '../src/database/database.service';
import {
  OutboxEntity,
  ProcessedMessageEntity,
  UserEntity,
} from '../src/database/entities';
import {
  NOTIFICATION_QUEUE_NAME,
  OutboxService,
  USER_EMAIL_OTP_EVENT,
  USER_MOBILE_OTP_EVENT,
  USER_REGISTERED_EVENT,
} from '../src/messaging/outbox/outbox.service';
import { RabbitMqVerificationDeliveryAdapter } from '../src/notifications/rabbitmq-verification-delivery.adapter';
import {
  VERIFICATION_DELIVERY,
  VerificationDeliveryPort,
} from '../src/notifications/verification-delivery.interface';
import {
  AUTH_EMAIL_VERIFIED_EVENT,
  AccountVerificationService,
} from '../src/services/account-verification.service';
import { UsersService } from '../src/services/users.service';

describe('REQ-12 Configurable Account Verification', () => {
  const originalEnv = { ...process.env };
  const userId = '22222222-2222-4222-8222-222222222222';

  let usersStore: Map<string, UserEntity>;
  let processedStore: Map<string, ProcessedMessageEntity>;
  let deliveryMock: jest.Mocked<VerificationDeliveryPort>;

  const createManager = () => ({
    create: (_entity: unknown, data: Partial<UserEntity | ProcessedMessageEntity>) =>
      ({ ...data }),
    save: async (entity: unknown, row: Record<string, unknown>) => {
      if (entity === ProcessedMessageEntity) {
        const saved = row as unknown as ProcessedMessageEntity;
        processedStore.set(saved.idempotencyKey, saved);
        return saved;
      }
      const saved = {
        status: 'ACTIVE',
        createdAt: new Date(),
        updatedAt: new Date(),
        ...row,
      } as unknown as UserEntity;
      usersStore.set(saved.id, saved);
      return saved;
    },
    findOne: async (entity: unknown, opts: { where: unknown }) => {
      if (entity === ProcessedMessageEntity) {
        const w = opts.where as { idempotencyKey: string };
        return processedStore.get(w.idempotencyKey) ?? null;
      }
      return null;
    },
    getRepository: () => ({
      createQueryBuilder: () => {
        let targetId = '';
        return {
          setLock: () => ({
            where: (_sql: string, params: { userId: string }) => {
              targetId = params.userId;
              return {
                getOne: async () => usersStore.get(targetId) ?? null,
              };
            },
          }),
        };
      },
    }),
  });

  const buildServices = () => {
    const config = new AccountVerificationConfig();
    const userRepo = {
      findOne: async ({ where }: { where: { id: string } }) =>
        usersStore.get(where.id) ?? null,
    };
    const dataSource = {
      transaction: async <T>(fn: (m: ReturnType<typeof createManager>) => Promise<T>) =>
        fn(createManager()),
    };
    const verificationService = new AccountVerificationService(
      config,
      userRepo as never,
      dataSource as never,
      deliveryMock,
    );
    const authClient = {
      connect: jest.fn(),
      close: jest.fn(),
      send: jest.fn(() =>
        of({
          success: true,
          credentialId: '33333333-3333-4333-8333-333333333333',
          userId,
        }),
      ),
    };
    const usersService = new UsersService(
      authClient as never,
      {} as DatabaseService,
      {} as never,
      userRepo as never,
      { insert: jest.fn() } as never,
      dataSource as never,
      verificationService,
    );

    return { config, verificationService, usersService };
  };

  beforeEach(() => {
    process.env = { ...originalEnv };
    usersStore = new Map();
    processedStore = new Map();
    deliveryMock = {
      sendEmailVerification: jest.fn().mockResolvedValue(undefined),
      sendMobileOtp: jest.fn().mockResolvedValue(undefined),
    };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('1. skips verification and marks account verified when AUTH_ACCOUNT_VERIFICATION_ENABLED=false', async () => {
    process.env.AUTH_ACCOUNT_VERIFICATION_ENABLED = 'false';
    process.env.AUTH_ACCOUNT_VERIFICATION_TYPES = 'email,mobile';
    const { usersService } = buildServices();

    await usersService.register({
      name: 'Disabled Flow',
      email: 'disabled@example.test',
      password: 'Password123!',
      mobile_number: '+94771234567',
    });

    const saved = Array.from(usersStore.values())[0];
    expect(saved.emailVerified).toBe(true);
    expect(saved.mobileVerified).toBe(true);
    expect(saved.accountVerified).toBe(true);
    expect(deliveryMock.sendEmailVerification).not.toHaveBeenCalled();
    expect(deliveryMock.sendMobileOtp).not.toHaveBeenCalled();
  });

  it('2 & 3. email-only config requires email verification for email registration, auto-verifies mobile registration', async () => {
    process.env.AUTH_ACCOUNT_VERIFICATION_ENABLED = 'true';
    process.env.AUTH_ACCOUNT_VERIFICATION_TYPES = 'email';
    const { usersService } = buildServices();

    await usersService.register({
      name: 'Email Reg',
      email: 'emailreg@example.test',
      password: 'Password123!',
      registrationChannel: 'email',
    });
    const emailUser = Array.from(usersStore.values())[0];
    expect(emailUser.emailVerified).toBe(false);
    expect(emailUser.accountVerified).toBe(false);
    expect(deliveryMock.sendEmailVerification).toHaveBeenCalledTimes(1);
    const emailOtp = deliveryMock.sendEmailVerification.mock.calls[0][0].otp;
    expect(emailOtp).toMatch(/^\d{6}$/);
    expect(emailUser.emailOtpHash).not.toBe(emailOtp);

    usersStore.clear();
    await usersService.register({
      name: 'Mobile Reg',
      email: 'mobilereg@example.test',
      password: 'Password123!',
      mobile_number: '+94771234568',
      registrationChannel: 'mobile',
    });
    const mobileUser = Array.from(usersStore.values())[0];
    expect(mobileUser.emailVerified).toBe(true);
    expect(mobileUser.mobileVerified).toBe(true);
    expect(mobileUser.accountVerified).toBe(true);
  });

  it('4 & 5. mobile-only config requires mobile OTP for mobile registration, auto-verifies email registration', async () => {
    process.env.AUTH_ACCOUNT_VERIFICATION_ENABLED = 'true';
    process.env.AUTH_ACCOUNT_VERIFICATION_TYPES = 'mobile';
    const { usersService } = buildServices();

    await usersService.register({
      name: 'Mobile Reg',
      email: 'm@example.test',
      password: 'Password123!',
      mobile_number: '+94771234569',
      registrationChannel: 'mobile',
    });
    const mobileUser = Array.from(usersStore.values())[0];
    expect(mobileUser.mobileVerified).toBe(false);
    expect(mobileUser.accountVerified).toBe(false);
    expect(deliveryMock.sendMobileOtp).toHaveBeenCalledTimes(1);
    const otpSent = deliveryMock.sendMobileOtp.mock.calls[0][0].otp;
    expect(otpSent).toMatch(/^\d{6}$/);
    expect(mobileUser.mobileOtpHash).not.toBe(otpSent);

    usersStore.clear();
    await usersService.register({
      name: 'Email Reg',
      email: 'e@example.test',
      password: 'Password123!',
      registrationChannel: 'email',
    });
    const emailUser = Array.from(usersStore.values())[0];
    expect(emailUser.emailVerified).toBe(true);
    expect(emailUser.accountVerified).toBe(true);
  });

  it('6, 7 & 8. email,mobile config requires both channels before accountVerified becomes true', async () => {
    process.env.AUTH_ACCOUNT_VERIFICATION_ENABLED = 'true';
    process.env.AUTH_ACCOUNT_VERIFICATION_TYPES = 'email,mobile';
    const { usersService, verificationService } = buildServices();

    await usersService.register({
      name: 'Both User',
      email: 'both@example.test',
      password: 'Password123!',
      mobile_number: '+94771234570',
    });

    const user = Array.from(usersStore.values())[0];
    const emailOtp = deliveryMock.sendEmailVerification.mock.calls[0][0].otp;
    const mobileOtp = deliveryMock.sendMobileOtp.mock.calls[0][0].otp;
    expect(emailOtp).toMatch(/^\d{6}$/);
    expect(mobileOtp).toMatch(/^\d{6}$/);

    const afterEmail = await verificationService.verifyEmail(
      user.id,
      emailOtp,
      'corr-1',
    );
    expect(afterEmail.emailVerified).toBe(true);
    expect(afterEmail.mobileVerified).toBe(false);
    expect(afterEmail.accountVerified).toBe(false);

    const afterMobile = await verificationService.verifyMobile(
      user.id,
      mobileOtp,
      'corr-2',
    );
    expect(afterMobile.emailVerified).toBe(true);
    expect(afterMobile.mobileVerified).toBe(true);
    expect(afterMobile.accountVerified).toBe(true);
    expect(afterMobile.accountVerifiedAt).not.toBeNull();
  });

  it('9, 10, 11, 12, 13 & 20. rejects invalid, expired, reused, and already-verified 6-digit OTPs', async () => {
    process.env.AUTH_ACCOUNT_VERIFICATION_ENABLED = 'true';
    process.env.AUTH_ACCOUNT_VERIFICATION_TYPES = 'email,mobile';
    const { usersService, verificationService } = buildServices();

    await usersService.register({
      name: 'Checks User',
      email: 'checks@example.test',
      password: 'Password123!',
      mobile_number: '+94771234571',
    });
    const user = Array.from(usersStore.values())[0];
    const validEmailOtp = deliveryMock.sendEmailVerification.mock.calls[0][0].otp;
    const validMobileOtp = deliveryMock.sendMobileOtp.mock.calls[0][0].otp;

    await expect(
      verificationService.verifyEmail(user.id, '000000', 'c1'),
    ).rejects.toThrow('Invalid email verification OTP');
    await expect(
      verificationService.verifyMobile(user.id, '000000', 'c2'),
    ).rejects.toThrow('Invalid mobile verification OTP');

    usersStore.get(user.id)!.emailOtpExpiresAt = new Date(Date.now() - 1000);
    await expect(
      verificationService.verifyEmail(user.id, validEmailOtp, 'c3'),
    ).rejects.toThrow('Email verification OTP has expired');
    usersStore.get(user.id)!.emailOtpExpiresAt = new Date(Date.now() + 60000);

    usersStore.get(user.id)!.mobileOtpExpiresAt = new Date(Date.now() - 1000);
    await expect(
      verificationService.verifyMobile(user.id, validMobileOtp, 'c4'),
    ).rejects.toThrow('Mobile verification OTP has expired');
    usersStore.get(user.id)!.mobileOtpExpiresAt = new Date(Date.now() + 60000);

    await verificationService.verifyEmail(user.id, validEmailOtp, 'c5');
    await expect(
      verificationService.verifyEmail(user.id, validEmailOtp, 'c6'),
    ).rejects.toThrow('Email is already verified');

    await verificationService.verifyMobile(user.id, validMobileOtp, 'c7');
    await expect(
      verificationService.verifyMobile(user.id, validMobileOtp, 'c8'),
    ).rejects.toThrow('Mobile number is already verified');
  });

  it('14, 15 & 16. enforces resend cooldown, previous OTP invalidation, max verify attempts, and max resend attempts', async () => {
    process.env.AUTH_ACCOUNT_VERIFICATION_ENABLED = 'true';
    process.env.AUTH_ACCOUNT_VERIFICATION_TYPES = 'email';
    process.env.VERIFICATION_RESEND_COOLDOWN_SECONDS = '60';
    process.env.VERIFICATION_MAX_VERIFY_ATTEMPTS = '2';
    process.env.VERIFICATION_MAX_RESEND_ATTEMPTS = '2';
    const { usersService, verificationService } = buildServices();

    await usersService.register({
      name: 'Rate User',
      email: 'rate@example.test',
      password: 'Password123!',
    });
    const user = Array.from(usersStore.values())[0];
    const firstOtp = deliveryMock.sendEmailVerification.mock.calls[0][0].otp;

    await expect(
      verificationService.resendVerification(user.id, 'email', 'c-cool'),
    ).rejects.toThrow('Please wait');

    usersStore.get(user.id)!.emailOtpLastSentAt = new Date(Date.now() - 120_000);
    await verificationService.resendVerification(user.id, 'email', 'c-res1');
    const secondOtp = deliveryMock.sendEmailVerification.mock.calls[1][0].otp;
    expect(secondOtp).toMatch(/^\d{6}$/);

    if (firstOtp !== secondOtp) {
      await expect(
        verificationService.verifyEmail(user.id, firstOtp, 'c-old'),
      ).rejects.toThrow('Invalid email verification OTP');
    } else {
      await expect(
        verificationService.verifyEmail(user.id, '000001', 'c-old'),
      ).rejects.toThrow('Invalid email verification OTP');
    }
    await expect(
      verificationService.verifyEmail(user.id, '000002', 'c-wrong2'),
    ).rejects.toThrow('Invalid email verification OTP');
    await expect(
      verificationService.verifyEmail(user.id, secondOtp, 'c-locked'),
    ).rejects.toThrow('Maximum email verification attempts exceeded');

    usersStore.get(user.id)!.emailOtpLastSentAt = new Date(Date.now() - 120_000);
    await verificationService.resendVerification(user.id, 'email', 'c-res2');
    usersStore.get(user.id)!.emailOtpLastSentAt = new Date(Date.now() - 120_000);
    await expect(
      verificationService.resendVerification(user.id, 'email', 'c-res3'),
    ).rejects.toThrow('Maximum email verification resend attempts exceeded');
  });

  it.each(['google', 'apple', 'facebook'] as const)(
    '17-19. auto-verifies %s OAuth registrations',
    async (provider) => {
      process.env.AUTH_ACCOUNT_VERIFICATION_ENABLED = 'true';
      process.env.AUTH_ACCOUNT_VERIFICATION_TYPES = 'email,mobile';
      const { usersService } = buildServices();

      await usersService.createOAuthUser({
        userId,
        credentialId: '44444444-4444-4444-8444-444444444444',
        email: `${provider}@example.test`,
        provider,
        idempotencyKey: `oauth:${provider}`,
      });

      const saved = usersStore.get(userId)!;
      expect(saved.registrationChannel).toBe(provider);
      expect(saved.emailVerified).toBe(true);
      expect(saved.accountVerified).toBe(true);
      expect(deliveryMock.sendEmailVerification).not.toHaveBeenCalled();
      expect(deliveryMock.sendMobileOtp).not.toHaveBeenCalled();
    },
  );

  it('never logs plaintext email or mobile OTPs in RabbitMqVerificationDeliveryAdapter and enqueues outbox events to notification_queue', async () => {
    const enqueuedRows: Array<Record<string, unknown>> = [];
    const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation();

    const dbMock = {
      withTransaction: jest.fn(async (fn: (c: unknown) => Promise<unknown>) =>
        fn({}),
      ),
    } as unknown as DatabaseService;

    const outboxMock = {
      enqueue: jest.fn(async (_client: unknown, params: Record<string, unknown>) => {
        enqueuedRows.push(params);
        return 'outbox-1';
      }),
      enqueueWithManager: jest.fn(
        async (_manager: unknown, params: Record<string, unknown>) => {
          enqueuedRows.push(params);
          return 'outbox-2';
        },
      ),
      triggerImmediateFlush: jest.fn().mockResolvedValue(1),
    } as unknown as OutboxService;

    const adapter = new RabbitMqVerificationDeliveryAdapter(dbMock, outboxMock);

    await adapter.sendEmailVerification({
      userId,
      toEmail: 'a@example.test',
      otp: '123456',
      expiresAt: new Date(Date.now() + 300_000),
      correlationId: 'c-log',
    });
    await adapter.sendMobileOtp({
      userId,
      toMobileNumber: '+94771234567',
      otp: '987654',
      expiresAt: new Date(Date.now() + 300_000),
      correlationId: 'c-log',
    });

    const output = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    logSpy.mockRestore();
    expect(output).not.toContain('123456');
    expect(output).not.toContain('987654');

    expect(enqueuedRows).toHaveLength(2);
    expect(enqueuedRows[0]).toMatchObject({
      eventType: USER_EMAIL_OTP_EVENT,
      routingTarget: `queue:${NOTIFICATION_QUEUE_NAME}`,
    });
    expect(enqueuedRows[1]).toMatchObject({
      eventType: USER_MOBILE_OTP_EVENT,
      routingTarget: `queue:${NOTIFICATION_QUEUE_NAME}`,
    });
    expect(outboxMock.triggerImmediateFlush).toHaveBeenCalledTimes(2);
  });

  describe('UsersVerificationController HTTP contract', () => {
    let app: INestApplication;
    let allowAuth = true;
    let serviceMock: jest.Mocked<
      Pick<
        AccountVerificationService,
        'getVerificationStatus' | 'verifyEmail' | 'verifyMobile' | 'resendVerification'
      >
    >;

    beforeEach(async () => {
      allowAuth = true;
      serviceMock = {
        getVerificationStatus: jest.fn(),
        verifyEmail: jest.fn(),
        verifyMobile: jest.fn(),
        resendVerification: jest.fn(),
      };

      const mod = await Test.createTestingModule({
        controllers: [UsersVerificationController],
        providers: [
          { provide: AccountVerificationService, useValue: serviceMock },
        ],
      })
        .overrideGuard(JwtAuthGuard)
        .useValue({
          canActivate: (ctx: {
            switchToHttp: () => { getRequest: () => AuthenticatedRequest };
          }) => {
            if (!allowAuth) {
              throw new ApiErrorException(
                HttpStatus.UNAUTHORIZED,
                'AUTH_TOKEN_MISSING',
                'Missing Bearer access token',
              );
            }
            ctx.switchToHttp().getRequest().user = {
              sub: userId,
              jti: 'j1',
              permissions: [],
            };
            return true;
          },
        })
        .compile();

      app = mod.createNestApplication();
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
      await app.init();
    });

    afterEach(async () => {
      await app.close();
    });

    it('enforces authentication and wraps verification responses using MOBIOS envelope', async () => {
      allowAuth = false;
      const unauth = await request(app.getHttpServer()).get(
        '/v1/users/me/verification-status',
      );
      expect(unauth.status).toBe(401);

      allowAuth = true;
      serviceMock.getVerificationStatus.mockResolvedValueOnce({
        userId,
        registrationChannel: 'email',
        emailVerified: false,
        emailVerifiedAt: null,
        mobileVerified: false,
        mobileVerifiedAt: null,
        accountVerified: false,
        accountVerifiedAt: null,
        requiredChannels: ['email' as const],
      });
      const statusRes = await request(app.getHttpServer()).get(
        '/v1/users/me/verification-status',
      );
      expect(statusRes.status).toBe(200);
      expect(statusRes.body.status).toBe('success');
      expect(statusRes.body.data.userId).toBe(userId);
    });

    it('accepts { otp } and rejects legacy { token } or invalid OTP formats on email and mobile endpoints', async () => {
      const legacyRes = await request(app.getHttpServer())
        .post('/v1/users/me/verification/email')
        .send({ token: 'legacy-hex-token' });
      expect(legacyRes.status).toBe(400);

      const badEmailOtp = await request(app.getHttpServer())
        .post('/v1/users/me/verification/email')
        .send({ otp: '12ab' });
      expect(badEmailOtp.status).toBe(400);

      const badMobileOtp = await request(app.getHttpServer())
        .post('/v1/users/me/verification/mobile')
        .send({ otp: '12345' });
      expect(badMobileOtp.status).toBe(400);

      const mockStatus = {
        userId,
        registrationChannel: 'email',
        emailVerified: true,
        emailVerifiedAt: new Date().toISOString(),
        mobileVerified: false,
        mobileVerifiedAt: null,
        accountVerified: true,
        accountVerifiedAt: new Date().toISOString(),
        requiredChannels: ['email' as const],
      };
      serviceMock.verifyEmail.mockResolvedValueOnce(mockStatus);
      serviceMock.verifyMobile.mockResolvedValueOnce(mockStatus);

      const okEmail = await request(app.getHttpServer())
        .post('/v1/users/me/verification/email')
        .send({ otp: '123456' });
      expect(okEmail.status).toBe(200);
      expect(serviceMock.verifyEmail).toHaveBeenCalledWith(
        userId,
        '123456',
        expect.any(String),
      );

      const okMobile = await request(app.getHttpServer())
        .post('/v1/users/me/verification/mobile')
        .send({ otp: '654321' });
      expect(okMobile.status).toBe(200);
      expect(serviceMock.verifyMobile).toHaveBeenCalledWith(
        userId,
        '654321',
        expect.any(String),
      );
    });
  });

  describe('Outbox Event Emission (user.registered.v1 & OTP events)', () => {
    it('emits user.registered.v1 alongside verification OTP events on registration without logging plaintext OTPs', async () => {
      process.env.AUTH_ACCOUNT_VERIFICATION_ENABLED = 'true';
      process.env.AUTH_ACCOUNT_VERIFICATION_TYPES = 'email,mobile';
      process.env.FRONTEND_LOGIN_URL = 'http://localhost:5173/login';

      const savedOutbox: OutboxEntity[] = [];
      const makeTxManager = () => ({
        create: (_entity: unknown, data: Record<string, unknown>) => ({ ...data }),
        save: async (entity: unknown, row: Record<string, unknown>) => {
          if (entity === OutboxEntity) {
            savedOutbox.push(row as unknown as OutboxEntity);
            return row;
          }
          if (entity === ProcessedMessageEntity) {
            processedStore.set(
              (row as unknown as ProcessedMessageEntity).idempotencyKey,
              row as unknown as ProcessedMessageEntity,
            );
            return row;
          }
          const saved = {
            status: 'ACTIVE',
            createdAt: new Date(),
            updatedAt: new Date(),
            ...row,
          } as unknown as UserEntity;
          usersStore.set(saved.id, saved);
          return saved;
        },
        findOne: async () => null,
      });

      const outboxService = new OutboxService({} as DatabaseService);
      const flushSpy = jest
        .spyOn(outboxService, 'triggerImmediateFlush')
        .mockResolvedValue(3);

      const realDelivery = new RabbitMqVerificationDeliveryAdapter(
        {} as DatabaseService,
        outboxService,
      );

      const dataSource = {
        transaction: async <T>(fn: (m: ReturnType<typeof makeTxManager>) => Promise<T>) =>
          fn(makeTxManager()),
      };

      const config = new AccountVerificationConfig();
      const verificationService = new AccountVerificationService(
        config,
        { findOne: async () => null } as never,
        dataSource as never,
        realDelivery,
        outboxService,
      );

      const usersService = new UsersService(
        {
          connect: jest.fn(),
          close: jest.fn(),
          send: jest.fn(() =>
            of({
              success: true,
              credentialId: '33333333-3333-4333-8333-333333333333',
              userId,
            }),
          ),
        } as never,
        {} as DatabaseService,
        {} as never,
        { findOne: async () => null } as never,
        { insert: jest.fn() } as never,
        dataSource as never,
        verificationService,
        outboxService,
      );

      await usersService.register({
        name: 'Outbox User',
        email: 'outbox@example.test',
        password: 'Password123!',
        mobile_number: '+94771234567',
      });

      expect(flushSpy).toHaveBeenCalledTimes(1);
      expect(savedOutbox.map((o) => o.eventType)).toEqual([
        USER_REGISTERED_EVENT,
        USER_EMAIL_OTP_EVENT,
        USER_MOBILE_OTP_EVENT,
      ]);
      for (const row of savedOutbox) {
        expect(row.routingTarget).toBe(`queue:${NOTIFICATION_QUEUE_NAME}`);
      }
      expect(savedOutbox[0].payload).toMatchObject({
        eventType: USER_REGISTERED_EVENT,
        producer: 'user-service',
        payload: {
          channel: 'EMAIL',
          to: 'outbox@example.test',
          name: 'Outbox User',
          loginUrl: 'http://localhost:5173/login',
        },
      });
    });

    it('enqueues auth.account.email_verified.v1 on email OTP verification and not on mobile OTP verification', async () => {
      const userId = '44444444-4444-4444-8444-444444444444';
      const emailUser = {
        id: userId,
        email: 'verified@example.test',
        mobileNumber: '+94771234567',
        registrationChannel: 'local',
        emailVerified: false,
        emailVerifiedAt: null,
        emailOtpHash: AccountVerificationService.hashSecret('123456'),
        emailOtpExpiresAt: new Date(Date.now() + 300_000),
        emailOtpAttempts: 0,
        mobileVerified: false,
        mobileVerifiedAt: null,
        mobileOtpHash: AccountVerificationService.hashSecret('654321'),
        mobileOtpExpiresAt: new Date(Date.now() + 300_000),
        mobileOtpAttempts: 0,
        accountVerified: false,
        accountVerifiedAt: null,
        status: 'ACTIVE',
      } as unknown as UserEntity;

      const enqueued: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
      const outboxService = {
        enqueueWithManager: jest.fn(async (_manager, params) => {
          enqueued.push(params);
          return 'outbox-1';
        }),
        triggerImmediateFlush: jest.fn().mockResolvedValue(1),
      } as unknown as OutboxService;

      const manager = {
        getRepository: () => ({
          createQueryBuilder: () => ({
            setLock: () => ({
              where: () => ({
                getOne: async () => emailUser,
              }),
            }),
          }),
        }),
        save: jest.fn(async (_entity, data) => data),
      };

      const dataSource = {
        transaction: async <T>(fn: (m: typeof manager) => Promise<T>) => fn(manager),
      };

      const service = new AccountVerificationService(
        new AccountVerificationConfig(),
        { findOne: async () => null } as never,
        dataSource as never,
        {} as VerificationDeliveryPort,
        outboxService,
      );

      const emailResult = await service.verifyEmail(userId, '123456', 'corr-ev-1');
      expect(emailResult.emailVerified).toBe(true);
      expect(enqueued).toHaveLength(1);
      expect(enqueued[0].eventType).toBe(AUTH_EMAIL_VERIFIED_EVENT);
      expect(enqueued[0].payload).toMatchObject({
        userId,
        email: 'verified@example.test',
        correlationId: 'corr-ev-1',
      });
      expect(outboxService.triggerImmediateFlush).toHaveBeenCalledTimes(1);

      const mobileResult = await service.verifyMobile(userId, '654321', 'corr-mv-1');
      expect(mobileResult.mobileVerified).toBe(true);
      expect(enqueued).toHaveLength(1);
      expect(outboxService.triggerImmediateFlush).toHaveBeenCalledTimes(1);
    });
  });
});
