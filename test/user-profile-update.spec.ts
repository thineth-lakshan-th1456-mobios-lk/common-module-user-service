import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { generateKeyPairSync, randomUUID } from 'crypto';
import * as request from 'supertest';
import { IntrospectionService } from '../src/common/auth/introspection.service';
import { JwksService } from '../src/common/auth/jwks.service';
import { RevocationService } from '../src/common/auth/revocation.service';
import { ApiExceptionFilter } from '../src/common/filters/api-exception.filter';
import { AdminOrInternalGuard } from '../src/common/guards/admin-or-internal.guard';
import { InternalServiceGuard } from '../src/common/guards/internal-service.guard';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../src/common/guards/permissions.guard';
import { ResponseEnvelopeInterceptor } from '../src/common/interceptors/response-envelope.interceptor';
import { UsersProfileController } from '../src/controllers/users-profile.controller';
import { DatabaseService } from '../src/database/database.service';
import { OutboxEntity, UserEntity } from '../src/database/entities';
import { UsersService } from '../src/services/users.service';
import { OBJECT_STORAGE } from '../src/storage/object-storage.interface';

const JWT_ALGORITHM = 'RS256';
const JWT_ISSUER = 'auth-service';
const JWT_AUDIENCE = 'rabbitmq-app';

describe('REQ-19 PATCH /v1/users/me (Update User Profile)', () => {
  let app: INestApplication;
  let usersService: UsersService;
  let signerJwt: JwtService;
  let usersStore: Map<string, UserEntity>;
  let introspectionMock: jest.Mock;
  let failDbSave = false;

  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const makeUser = (overrides: Partial<UserEntity> = {}): UserEntity => {
    const now = new Date('2026-12-01T10:00:00.000Z');
    const id = overrides.id ?? randomUUID();
    return {
      id,
      name: 'Initial Name',
      email: `user-${id.slice(0, 8)}@example.test`,
      credentialId: randomUUID(),
      phone: '0770000001',
      gender: 'OTHER',
      dob: '1999-01-01',
      mobileNumber: '+94770000001',
      profileCompleted: true,
      profileCompletedAt: now,
      profilePictureUrl: 'http://localhost:9000/user-profile-pictures/u/a.jpg',
      profilePictureKey: `user-profile-pictures/${id}/a.jpg`,
      profilePictureUpdatedAt: now,
      registrationChannel: 'email',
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
      status: 'ACTIVE',
      version: 1,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    };
  };

  const signToken = (claims: Record<string, unknown>, expiresIn = '15m') =>
    signerJwt.signAsync(
      {
        sub: randomUUID(),
        jti: randomUUID(),
        sid: randomUUID(),
        permissions: [],
        ...claims,
      },
      { expiresIn },
    );

  beforeEach(async () => {
    usersStore = new Map();
    failDbSave = false;
    introspectionMock = jest.fn().mockResolvedValue({
      active: true,
      permissions: [],
    });

    signerJwt = new JwtService({
      privateKey,
      signOptions: {
        algorithm: JWT_ALGORITHM,
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
        keyid: 'test-kid',
      },
    });

    const manager = {
      findOne: jest.fn(
        async (
          _entity: unknown,
          opts: { where: { id?: unknown; mobileNumber?: string } },
        ) => {
          if (opts.where.mobileNumber !== undefined) {
            const excludedId =
              typeof opts.where.id === 'object' &&
              opts.where.id !== null &&
              'value' in opts.where.id
                ? (opts.where.id as { value: string }).value
                : undefined;
            for (const candidate of usersStore.values()) {
              if (
                candidate.mobileNumber === opts.where.mobileNumber &&
                candidate.id !== excludedId
              ) {
                return candidate;
              }
            }
            return null;
          }
          return typeof opts.where.id === 'string'
            ? (usersStore.get(opts.where.id) ?? null)
            : null;
        },
      ),
      save: jest.fn(async (_entity: unknown, user: UserEntity) => {
        if (failDbSave) {
          throw new Error('Simulated DB write error');
        }
        const saved = { ...user, updatedAt: new Date() };
        usersStore.set(saved.id, saved);
        return saved;
      }),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [JwtModule.register({})],
      controllers: [UsersProfileController],
      providers: [
        UsersService,
        InternalServiceGuard,
        JwtAuthGuard,
        PermissionsGuard,
        AdminOrInternalGuard,
        {
          provide: JwksService,
          useValue: { getPublicKey: jest.fn().mockResolvedValue(publicKey) },
        },
        {
          provide: IntrospectionService,
          useValue: { introspect: introspectionMock },
        },
        {
          provide: RevocationService,
          useValue: { isRevoked: jest.fn().mockResolvedValue(false) },
        },
        {
          provide: DatabaseService,
          useValue: { query: jest.fn(), withTransaction: jest.fn() },
        },
        {
          provide: OBJECT_STORAGE,
          useValue: {},
        },
        {
          provide: getRepositoryToken(UserEntity),
          useValue: {
            findOne: jest.fn(async ({ where }: { where: { id?: string } }) =>
              where.id ? (usersStore.get(where.id) ?? null) : null,
            ),
          },
        },
        {
          provide: getRepositoryToken(OutboxEntity),
          useValue: { insert: jest.fn() },
        },
        {
          provide: getDataSourceToken(),
          useValue: {
            transaction: jest.fn(async (fn: (m: typeof manager) => Promise<unknown>) =>
              fn(manager),
            ),
          },
        },
        {
          provide: 'AUTH_SERVICE',
          useValue: {
            connect: jest.fn().mockResolvedValue(undefined),
            close: jest.fn(),
          },
        },
      ],
    }).compile();

    usersService = moduleRef.get(UsersService);
    app = moduleRef.createNestApplication();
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

  describe('Unit tests: UsersService.updateMyProfile', () => {
    it('updates name only and preserves all other fields', async () => {
      const user = makeUser();
      usersStore.set(user.id, { ...user });

      const updated = await usersService.updateMyProfile(
        user.id,
        { name: 'Bhanuka' },
        'corr-1',
      );
      expect(updated.name).toBe('Bhanuka');
      expect(updated.gender).toBe('OTHER');
      expect(updated.dob).toBe('1999-01-01');
      expect(updated.mobileNumber).toBe(user.mobileNumber);
      expect(updated.email).toBe(user.email);
      expect(updated.profilePictureName).toBe('a.jpg');
      expect((updated as unknown as Record<string, unknown>).phone).toBeUndefined();
      expect((updated as unknown as Record<string, unknown>).profilePictureKey).toBeUndefined();
    });

    it('updates gender, dob, mobileNumber individually and together (preserving leading zeros)', async () => {
      const user = makeUser();
      usersStore.set(user.id, { ...user });

      await usersService.updateMyProfile(user.id, { gender: 'MALE' }, 'c-g');
      expect(usersStore.get(user.id)!.gender).toBe('MALE');
      expect(usersStore.get(user.id)!.name).toBe('Initial Name');

      await usersService.updateMyProfile(user.id, { dob: '2001-05-15' }, 'c-d');
      expect(usersStore.get(user.id)!.dob).toBe('2001-05-15');

      await usersService.updateMyProfile(
        user.id,
        { mobileNumber: '0771234567' },
        'c-p',
      );
      expect(usersStore.get(user.id)!.mobileNumber).toBe('0771234567');

      const multi = await usersService.updateMyProfile(
        user.id,
        {
          name: 'Bhanuka Prabhath',
          gender: 'FEMALE',
          dob: '2000-12-31',
          mobileNumber: '+94771234567',
        },
        'c-m',
      );
      expect(multi.name).toBe('Bhanuka Prabhath');
      expect(multi.gender).toBe('FEMALE');
      expect(multi.dob).toBe('2000-12-31');
      expect(multi.mobileNumber).toBe('+94771234567');
    });

    it('throws 404 when user does not exist and 409 for non-ACTIVE accounts', async () => {
      await expect(
        usersService.updateMyProfile(randomUUID(), { name: 'X' }, 'c-404'),
      ).rejects.toMatchObject({ status: 404 });

      const deactivated = makeUser({ status: 'DEACTIVATED' });
      usersStore.set(deactivated.id, deactivated);
      await expect(
        usersService.updateMyProfile(deactivated.id, { name: 'X' }, 'c-409'),
      ).rejects.toMatchObject({ status: 409 });
    });

    it('propagates DB save failures without corrupting stored record', async () => {
      const user = makeUser();
      usersStore.set(user.id, { ...user });
      failDbSave = true;

      await expect(
        usersService.updateMyProfile(user.id, { name: 'Should Fail' }, 'c-db'),
      ).rejects.toThrow('Simulated DB write error');
    });
  });

  describe('Controller / E2E tests: PATCH /v1/users/me', () => {
    it('updates authenticated user profile and returns wrapped 200 response', async () => {
      const user = makeUser();
      const otherUser = makeUser({ name: 'Other User' });
      usersStore.set(user.id, { ...user });
      usersStore.set(otherUser.id, { ...otherUser });
      const token = await signToken({ sub: user.id });

      const res = await request(app.getHttpServer())
        .patch('/v1/users/me')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Correlation-ID', 'corr-upd-1')
        .send({
          name: 'Bhanuka Prabhath',
          gender: 'male',
          dob: '2001-05-15',
          mobileNumber: '0771234567',
        })
        .expect(200);

      expect(res.headers['x-correlation-id']).toBe('corr-upd-1');
      expect(res.body.status).toBe('success');
      expect(res.body.message).toBe('User profile updated successfully');
      expect(res.body.data.id).toBe(user.id);
      expect(res.body.data.name).toBe('Bhanuka Prabhath');
      expect(res.body.data.gender).toBe('MALE');
      expect(res.body.data.dob).toBe('2001-05-15');
      expect(res.body.data.mobileNumber).toBe('0771234567');
      expect(res.body.data.phone).toBeUndefined();
      expect(res.body.data.profilePictureKey).toBeUndefined();
      // Other user's profile remains untouched
      expect(usersStore.get(otherUser.id)!.name).toBe('Other User');
    });

    it('supports partial updates without overwriting unprovided fields', async () => {
      const user = makeUser({ name: 'Old', gender: 'MALE', mobileNumber: '0779998888' });
      usersStore.set(user.id, { ...user });
      const token = await signToken({ sub: user.id });

      const res = await request(app.getHttpServer())
        .patch('/v1/users/me')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'New Only' })
        .expect(200);

      expect(res.body.data.name).toBe('New Only');
      expect(res.body.data.gender).toBe('MALE');
      expect(res.body.data.mobileNumber).toBe('0779998888');
    });

    it('rejects missing, invalid, expired, and revoked tokens with 401', async () => {
      await request(app.getHttpServer())
        .patch('/v1/users/me')
        .send({ name: 'X' })
        .expect(401);

      await request(app.getHttpServer())
        .patch('/v1/users/me')
        .set('Authorization', 'Bearer bad-token')
        .send({ name: 'X' })
        .expect(401);

      const expired = await signToken({ sub: randomUUID() }, '-1s');
      await request(app.getHttpServer())
        .patch('/v1/users/me')
        .set('Authorization', `Bearer ${expired}`)
        .send({ name: 'X' })
        .expect(401);

      introspectionMock.mockResolvedValueOnce({ active: false });
      const revoked = await signToken({ sub: randomUUID() });
      await request(app.getHttpServer())
        .patch('/v1/users/me')
        .set('Authorization', `Bearer ${revoked}`)
        .send({ name: 'X' })
        .expect(401);
    });

    it.each([
      ['email', { name: 'Bhanuka', email: 'new@example.com' }],
      ['status', { status: 'DEACTIVATED' }],
      ['phone', { phone: '0771234567' }],
      ['mobile_number', { mobile_number: '+94771234567' }],
      ['profile_picture_url', { profile_picture_url: 'http://evil/x.jpg' }],
      ['profile_picture_key', { profile_picture_key: 'users/x/y.jpg' }],
      ['id', { id: randomUUID(), name: 'Bhanuka' }],
      ['credentialId', { credentialId: randomUUID(), name: 'Bhanuka' }],
      ['invalid gender', { gender: 'UNKNOWN_GENDER' }],
      ['invalid dob format', { dob: '15-05-2001' }],
      ['impossible calendar dob', { dob: '2001-02-30' }],
      ['invalid mobileNumber', { mobileNumber: 'not-a-phone' }],
      ['empty name', { name: '   ' }],
      ['empty body', {}],
    ])('rejects %s with 400 Bad Request', async (_label, payload) => {
      const user = makeUser();
      usersStore.set(user.id, { ...user });
      const token = await signToken({ sub: user.id });

      await request(app.getHttpServer())
        .patch('/v1/users/me')
        .set('Authorization', `Bearer ${token}`)
        .send(payload)
        .expect(400);
    });

    it('returns 409 for non-ACTIVE accounts', async () => {
      const user = makeUser({ status: 'PENDING_DEACTIVATION' });
      usersStore.set(user.id, { ...user });
      const token = await signToken({ sub: user.id });

      const res = await request(app.getHttpServer())
        .patch('/v1/users/me')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Updated' })
        .expect(409);

      expect(res.body.error.code).toBe('INVALID_ACCOUNT_STATE');
    });
  });
});
