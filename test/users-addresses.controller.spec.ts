import {
  HttpStatus,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { generateKeyPairSync, randomUUID } from 'crypto';
import * as request from 'supertest';
import { IntrospectionService } from '../src/common/auth/introspection.service';
import { JwksService } from '../src/common/auth/jwks.service';
import { RevocationService } from '../src/common/auth/revocation.service';
import { AddressType } from '../src/common/enums/address-type.enum';
import { ApiErrorException } from '../src/common/errors/api-error.exception';
import { ApiExceptionFilter } from '../src/common/filters/api-exception.filter';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { ResponseEnvelopeInterceptor } from '../src/common/interceptors/response-envelope.interceptor';
import { UsersAddressesController } from '../src/controllers/users-addresses.controller';
import { UserAddressResponseDto } from '../src/dto/user-address.dto';
import { UserAddressesService } from '../src/services/user-addresses.service';

describe('REQ-16 Phase 4: UsersAddressesController', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const publicKeyPem = publicKey
    .export({ type: 'spki', format: 'pem' })
    .toString();
  const privateKeyPem = privateKey
    .export({ type: 'pkcs8', format: 'pem' })
    .toString();

  let app: INestApplication;
  let jwtService: JwtService;
  let revokedJtis: Set<string>;
  let serviceMock: {
    getAddresses: jest.Mock;
    getAddressById: jest.Mock;
    createAddress: jest.Mock;
    updateAddress: jest.Mock;
    setDefaultAddress: jest.Mock;
    deleteAddress: jest.Mock;
  };

  const sampleAddress: UserAddressResponseDto = {
    id: '11111111-1111-4111-8111-111111111111',
    userId: '22222222-2222-4222-8222-222222222222',
    label: 'Home',
    addressType: AddressType.BOTH,
    recipientName: 'Bhanuka Prabhath',
    contactPhone: '+94771234567',
    line1: 'No. 25, Main Street',
    line2: 'Near the town',
    city: 'Welimada',
    state: 'Uva Province',
    postalCode: '90200',
    countryCode: 'LK',
    latitude: 6.9061,
    longitude: 80.9072,
    isDefault: true,
    createdAt: '2026-12-16T04:00:00.000Z',
    updatedAt: '2026-12-16T04:00:00.000Z',
  };

  const validCreateBody = {
    label: 'Home',
    addressType: 'BOTH',
    recipientName: 'Bhanuka Prabhath',
    contactPhone: '+94771234567',
    line1: 'No. 25, Main Street',
    line2: 'Near the town',
    city: 'Welimada',
    state: 'Uva Province',
    postalCode: '90200',
    countryCode: 'LK',
    latitude: 6.9061,
    longitude: 80.9072,
    isDefault: true,
  };

  function signToken(sub: string, overrides: Record<string, unknown> = {}) {
    return jwtService.sign(
      {
        sub,
        email: 'user@example.test',
        jti: randomUUID(),
        token_use: 'access',
        iss: 'auth-service',
        aud: 'common-module',
        ...overrides,
      },
      {
        algorithm: 'RS256',
        privateKey: privateKeyPem,
        keyid: 'test-kid-1',
        expiresIn: '15m',
      },
    );
  }

  beforeEach(async () => {
    process.env.JWT_ISSUER = 'auth-service';
    process.env.JWT_AUDIENCE = 'common-module';
    revokedJtis = new Set();

    serviceMock = {
      getAddresses: jest.fn(async () => [sampleAddress]),
      getAddressById: jest.fn(async () => sampleAddress),
      createAddress: jest.fn(async () => sampleAddress),
      updateAddress: jest.fn(async () => ({
        ...sampleAddress,
        label: 'Office',
      })),
      setDefaultAddress: jest.fn(async () => sampleAddress),
      deleteAddress: jest.fn(async () => undefined),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [JwtModule.register({})],
      controllers: [UsersAddressesController],
      providers: [
        JwtAuthGuard,
        { provide: UserAddressesService, useValue: serviceMock },
        {
          provide: JwksService,
          useValue: { getPublicKey: jest.fn(async () => publicKeyPem) },
        },
        {
          provide: RevocationService,
          useValue: {
            isTokenRevoked: jest.fn(async (jti: string) =>
              revokedJtis.has(jti),
            ),
          },
        },
        {
          provide: IntrospectionService,
          useValue: {
            introspect: jest.fn(async (token: string) => {
              const decoded = jwtService.decode(token) as { jti?: string };
              if (decoded?.jti && revokedJtis.has(decoded.jti)) {
                return { active: false };
              }
              return { active: true };
            }),
          },
        },
        { provide: APP_INTERCEPTOR, useClass: ResponseEnvelopeInterceptor },
      ],
    }).compile();

    jwtService = moduleRef.get(JwtService);
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(new ApiExceptionFilter());
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('rejects missing, expired, and revoked Bearer tokens with 401 across endpoints', async () => {
    const userId = sampleAddress.userId;
    const jti = randomUUID();
    const validToken = signToken(userId, { jti });
    const expiredToken = jwtService.sign(
      {
        sub: userId,
        email: 'user@example.test',
        jti: randomUUID(),
        token_use: 'access',
        iss: 'auth-service',
        aud: 'common-module',
      },
      {
        algorithm: 'RS256',
        privateKey: privateKeyPem,
        keyid: 'test-kid-1',
        expiresIn: '-5s',
      },
    );

    await request(app.getHttpServer())
      .get('/v1/users/me/addresses')
      .expect(401);

    await request(app.getHttpServer())
      .post('/v1/users/me/addresses')
      .set('Authorization', `Bearer ${expiredToken}`)
      .send(validCreateBody)
      .expect(401);

    revokedJtis.add(jti);
    await request(app.getHttpServer())
      .delete(`/v1/users/me/addresses/${sampleAddress.id}`)
      .set('Authorization', `Bearer ${validToken}`)
      .expect(401);
  });

  it('GET /v1/users/me/addresses returns addresses and supports addressType filtering', async () => {
    const userId = sampleAddress.userId;
    const token = signToken(userId);

    const res = await request(app.getHttpServer())
      .get('/v1/users/me/addresses')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(res.body.status).toBe('success');
    expect(res.body.data).toEqual([sampleAddress]);
    expect(serviceMock.getAddresses).toHaveBeenCalledWith(userId, undefined);

    for (const type of [
      AddressType.SHIPPING,
      AddressType.BILLING,
      AddressType.BOTH,
    ]) {
      await request(app.getHttpServer())
        .get(`/v1/users/me/addresses?addressType=${type.toLowerCase()}`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(serviceMock.getAddresses).toHaveBeenLastCalledWith(userId, type);
    }

    await request(app.getHttpServer())
      .get('/v1/users/me/addresses?addressType=INVALID')
      .set('Authorization', `Bearer ${token}`)
      .expect(400);
  });

  it('GET /v1/users/me/addresses/:addressId validates UUID, passes req.user.sub, and maps 404', async () => {
    const userId = sampleAddress.userId;
    const token = signToken(userId);

    const res = await request(app.getHttpServer())
      .get(`/v1/users/me/addresses/${sampleAddress.id}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(res.body.data).toEqual(sampleAddress);
    expect(serviceMock.getAddressById).toHaveBeenCalledWith(
      userId,
      sampleAddress.id,
    );

    await request(app.getHttpServer())
      .get('/v1/users/me/addresses/not-a-uuid')
      .set('Authorization', `Bearer ${token}`)
      .expect(400);

    serviceMock.getAddressById.mockRejectedValueOnce(
      new ApiErrorException(
        HttpStatus.NOT_FOUND,
        'ADDRESS_NOT_FOUND',
        'Address was not found',
      ),
    );
    await request(app.getHttpServer())
      .get(`/v1/users/me/addresses/${randomUUID()}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(404);
  });

  it('POST /v1/users/me/addresses creates address using req.user.sub and rejects userId override / invalid body', async () => {
    const userId = sampleAddress.userId;
    const token = signToken(userId);

    const res = await request(app.getHttpServer())
      .post('/v1/users/me/addresses')
      .set('Authorization', `Bearer ${token}`)
      .send(validCreateBody)
      .expect(201);

    expect(res.body.status).toBe('success');
    expect(res.body.data).toEqual(sampleAddress);
    expect(serviceMock.createAddress).toHaveBeenCalledWith(
      userId,
      expect.objectContaining({ label: 'Home', countryCode: 'LK' }),
    );

    // Reject client-supplied userId in payload
    await request(app.getHttpServer())
      .post('/v1/users/me/addresses')
      .set('Authorization', `Bearer ${token}`)
      .send({ ...validCreateBody, userId: randomUUID() })
      .expect(400);

    // Reject invalid body
    await request(app.getHttpServer())
      .post('/v1/users/me/addresses')
      .set('Authorization', `Bearer ${token}`)
      .send({ label: 'Home' })
      .expect(400);
  });

  it('PATCH /v1/users/me/addresses/:addressId updates partial payload, rejects empty {} and invalid UUID', async () => {
    const userId = sampleAddress.userId;
    const token = signToken(userId);

    const res = await request(app.getHttpServer())
      .patch(`/v1/users/me/addresses/${sampleAddress.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ label: 'Office' })
      .expect(200);

    expect(res.body.data.label).toBe('Office');
    expect(serviceMock.updateAddress).toHaveBeenCalledWith(
      userId,
      sampleAddress.id,
      { label: 'Office' },
    );

    await request(app.getHttpServer())
      .patch(`/v1/users/me/addresses/${sampleAddress.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(400);

    await request(app.getHttpServer())
      .patch('/v1/users/me/addresses/bad-uuid')
      .set('Authorization', `Bearer ${token}`)
      .send({ label: 'Office' })
      .expect(400);
  });

  it('PATCH /v1/users/me/addresses/:addressId/default sets default and validates UUID', async () => {
    const userId = sampleAddress.userId;
    const token = signToken(userId);

    const res = await request(app.getHttpServer())
      .patch(`/v1/users/me/addresses/${sampleAddress.id}/default`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(res.body.data).toEqual(sampleAddress);
    expect(serviceMock.setDefaultAddress).toHaveBeenCalledWith(
      userId,
      sampleAddress.id,
    );

    await request(app.getHttpServer())
      .patch('/v1/users/me/addresses/bad-uuid/default')
      .set('Authorization', `Bearer ${token}`)
      .expect(400);
  });

  it('DELETE /v1/users/me/addresses/:addressId deletes address and maps service exceptions', async () => {
    const userId = sampleAddress.userId;
    const token = signToken(userId);

    const res = await request(app.getHttpServer())
      .delete(`/v1/users/me/addresses/${sampleAddress.id}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(res.body).toEqual({
      status: 'success',
      message: 'User address deleted successfully',
      data: null,
    });
    expect(serviceMock.deleteAddress).toHaveBeenCalledWith(
      userId,
      sampleAddress.id,
    );

    await request(app.getHttpServer())
      .delete('/v1/users/me/addresses/bad-uuid')
      .set('Authorization', `Bearer ${token}`)
      .expect(400);

    serviceMock.deleteAddress.mockRejectedValueOnce(
      new ApiErrorException(
        HttpStatus.CONFLICT,
        'INVALID_ACCOUNT_STATE',
        'Account is not ACTIVE',
      ),
    );
    await request(app.getHttpServer())
      .delete(`/v1/users/me/addresses/${sampleAddress.id}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(409);
  });
});
