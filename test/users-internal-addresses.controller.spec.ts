import {
  HttpStatus,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import * as request from 'supertest';
import { AddressType } from '../src/common/enums/address-type.enum';
import { ApiErrorException } from '../src/common/errors/api-error.exception';
import { ApiExceptionFilter } from '../src/common/filters/api-exception.filter';
import { InternalServiceGuard } from '../src/common/guards/internal-service.guard';
import { ResponseEnvelopeInterceptor } from '../src/common/interceptors/response-envelope.interceptor';
import { UsersInternalAddressesController } from '../src/controllers/users-internal-addresses.controller';
import { UserAddressResponseDto } from '../src/dto/user-address.dto';
import { UserAddressesService } from '../src/services/user-addresses.service';

describe('REQ-16 Phase 5: UsersInternalAddressesController', () => {
  const SERVICE_TOKEN = 'test-internal-service-secret-token';
  let app: INestApplication;
  let serviceMock: {
    getAddressesByUserId: jest.Mock;
    getAddressByIdForUser: jest.Mock;
  };

  const targetUserId = '22222222-2222-4222-8222-222222222222';
  const targetAddressId = '11111111-1111-4111-8111-111111111111';

  const sampleAddress: UserAddressResponseDto = {
    id: targetAddressId,
    userId: targetUserId,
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

  beforeEach(async () => {
    process.env.INTROSPECTION_SERVICE_TOKEN = SERVICE_TOKEN;

    serviceMock = {
      getAddressesByUserId: jest.fn(async () => [sampleAddress]),
      getAddressByIdForUser: jest.fn(async () => sampleAddress),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [UsersInternalAddressesController],
      providers: [
        InternalServiceGuard,
        { provide: UserAddressesService, useValue: serviceMock },
        { provide: APP_INTERCEPTOR, useClass: ResponseEnvelopeInterceptor },
      ],
    }).compile();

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
    delete process.env.INTROSPECTION_SERVICE_TOKEN;
    await app.close();
  });

  it('rejects requests without x-service-token, with invalid x-service-token, or with only public Bearer JWT', async () => {
    await request(app.getHttpServer())
      .get(`/v1/users/${targetUserId}/addresses`)
      .expect(401);

    await request(app.getHttpServer())
      .get(`/v1/users/${targetUserId}/addresses`)
      .set('x-service-token', 'wrong-token')
      .expect(401);

    await request(app.getHttpServer())
      .get(`/v1/users/${targetUserId}/addresses`)
      .set('Authorization', 'Bearer some.public.jwt')
      .expect(401);

    await request(app.getHttpServer())
      .get(`/v1/users/${targetUserId}/addresses/${targetAddressId}`)
      .set('Authorization', 'Bearer some.public.jwt')
      .expect(401);

    delete process.env.INTROSPECTION_SERVICE_TOKEN;
    await request(app.getHttpServer())
      .get(`/v1/users/${targetUserId}/addresses`)
      .set('x-service-token', SERVICE_TOKEN)
      .expect(503);
  });

  it('GET /v1/users/:userId/addresses returns addresses, supports SHIPPING/BILLING/BOTH filters, and returns empty array', async () => {
    const res = await request(app.getHttpServer())
      .get(`/v1/users/${targetUserId}/addresses`)
      .set('x-service-token', SERVICE_TOKEN)
      .expect(200);

    expect(res.body).toEqual({
      status: 'success',
      message: 'User addresses retrieved successfully',
      data: [sampleAddress],
    });
    expect(serviceMock.getAddressesByUserId).toHaveBeenCalledWith(
      targetUserId,
      undefined,
    );

    for (const type of [
      AddressType.SHIPPING,
      AddressType.BILLING,
      AddressType.BOTH,
    ]) {
      await request(app.getHttpServer())
        .get(`/v1/users/${targetUserId}/addresses?addressType=${type}`)
        .set('x-service-token', SERVICE_TOKEN)
        .expect(200);
      expect(serviceMock.getAddressesByUserId).toHaveBeenLastCalledWith(
        targetUserId,
        type,
      );
    }

    serviceMock.getAddressesByUserId.mockResolvedValueOnce([]);
    const emptyRes = await request(app.getHttpServer())
      .get(`/v1/users/${targetUserId}/addresses`)
      .set('x-service-token', SERVICE_TOKEN)
      .expect(200);
    expect(emptyRes.body.data).toEqual([]);
  });

  it('GET /v1/users/:userId/addresses/:addressId returns single address and maps 404 for missing user/address', async () => {
    const res = await request(app.getHttpServer())
      .get(`/v1/users/${targetUserId}/addresses/${targetAddressId}`)
      .set('x-service-token', SERVICE_TOKEN)
      .expect(200);

    expect(res.body).toEqual({
      status: 'success',
      message: 'User address retrieved successfully',
      data: sampleAddress,
    });
    expect(serviceMock.getAddressByIdForUser).toHaveBeenCalledWith(
      targetUserId,
      targetAddressId,
    );

    serviceMock.getAddressByIdForUser.mockRejectedValueOnce(
      new ApiErrorException(
        HttpStatus.NOT_FOUND,
        'ADDRESS_NOT_FOUND',
        'Address was not found',
      ),
    );
    await request(app.getHttpServer())
      .get(`/v1/users/${targetUserId}/addresses/${randomUUID()}`)
      .set('x-service-token', SERVICE_TOKEN)
      .expect(404);
  });

  it('rejects invalid userId UUID, invalid addressId UUID, and invalid addressType with 400', async () => {
    await request(app.getHttpServer())
      .get('/v1/users/not-a-uuid/addresses')
      .set('x-service-token', SERVICE_TOKEN)
      .expect(400);

    await request(app.getHttpServer())
      .get(`/v1/users/${targetUserId}/addresses/not-a-uuid`)
      .set('x-service-token', SERVICE_TOKEN)
      .expect(400);

    await request(app.getHttpServer())
      .get(`/v1/users/${targetUserId}/addresses?addressType=INVALID`)
      .set('x-service-token', SERVICE_TOKEN)
      .expect(400);
  });
});
