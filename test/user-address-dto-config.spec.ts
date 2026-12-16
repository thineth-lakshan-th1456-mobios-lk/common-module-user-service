import { ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AddressType } from '../src/common/enums/address-type.enum';
import {
  AddressBookConfig,
  DEFAULT_USER_MAX_ADDRESSES,
} from '../src/config/address-book.config';
import { UserAddress } from '../src/database/entities/user-address.entity';
import {
  CreateUserAddressDto,
  ListUserAddressesQueryDto,
  UpdateUserAddressDto,
  UserAddressResponseDto,
} from '../src/dto/user-address.dto';

describe('REQ-16 Phase 1 & 2: AddressBookConfig & UserAddress DTOs', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });

  const validPayload = {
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

  it('1. validates a valid CreateUserAddressDto payload', async () => {
    const dto = (await pipe.transform(validPayload, {
      type: 'body',
      metatype: CreateUserAddressDto,
    })) as CreateUserAddressDto;

    expect(dto).toBeInstanceOf(CreateUserAddressDto);
    expect(dto.label).toBe('Home');
    expect(dto.addressType).toBe(AddressType.BOTH);
    expect(dto.countryCode).toBe('LK');
    expect(dto.latitude).toBe(6.9061);
    expect(dto.longitude).toBe(80.9072);
    expect(dto.isDefault).toBe(true);
  });

  it('2. rejects missing required fields on CreateUserAddressDto', async () => {
    await expect(
      pipe.transform(
        { label: 'Home' },
        { type: 'body', metatype: CreateUserAddressDto },
      ),
    ).rejects.toThrow();
  });

  it('3. rejects invalid E.164 contactPhone values', async () => {
    for (const contactPhone of ['0771234567', '+0123456', 'abc', '']) {
      await expect(
        pipe.transform(
          { ...validPayload, contactPhone },
          { type: 'body', metatype: CreateUserAddressDto },
        ),
      ).rejects.toThrow();
    }
  });

  it('4. rejects invalid addressType values', async () => {
    await expect(
      pipe.transform(
        { ...validPayload, addressType: 'WORK' },
        { type: 'body', metatype: CreateUserAddressDto },
      ),
    ).rejects.toThrow();
  });

  it('5. rejects invalid countryCode values', async () => {
    for (const countryCode of ['L', 'LKA', '12', '']) {
      await expect(
        pipe.transform(
          { ...validPayload, countryCode },
          { type: 'body', metatype: CreateUserAddressDto },
        ),
      ).rejects.toThrow();
    }
  });

  it('6. rejects latitude outside [-90, 90] and invalid numeric strings', async () => {
    for (const latitude of [-90.1, 90.1, 'not-a-number', '']) {
      await expect(
        pipe.transform(
          { ...validPayload, latitude },
          { type: 'body', metatype: CreateUserAddressDto },
        ),
      ).rejects.toThrow();
    }
  });

  it('7. rejects longitude outside [-180, 180] and invalid numeric strings', async () => {
    for (const longitude of [-180.1, 180.1, 'abc', '']) {
      await expect(
        pipe.transform(
          { ...validPayload, longitude },
          { type: 'body', metatype: CreateUserAddressDto },
        ),
      ).rejects.toThrow();
    }
  });

  it('8. rejects invalid boolean input for isDefault', async () => {
    for (const isDefault of ['true', 1, 'yes']) {
      await expect(
        pipe.transform(
          { ...validPayload, isDefault },
          { type: 'body', metatype: CreateUserAddressDto },
        ),
      ).rejects.toThrow();
    }
  });

  it('9. validates partial UpdateUserAddressDto and forbids immutable metadata fields', async () => {
    const partial = (await pipe.transform(
      { label: '  Office  ', isDefault: false },
      { type: 'body', metatype: UpdateUserAddressDto },
    )) as UpdateUserAddressDto;

    expect(partial.label).toBe('Office');
    expect(partial.isDefault).toBe(false);

    for (const forbidden of ['id', 'userId', 'createdAt', 'updatedAt']) {
      await expect(
        pipe.transform(
          { [forbidden]: 'value' },
          { type: 'body', metatype: UpdateUserAddressDto },
        ),
      ).rejects.toThrow();
    }
  });

  it('10. rejects empty {} body and invalid fields on UpdateUserAddressDto', async () => {
    await expect(
      pipe.transform({}, { type: 'body', metatype: UpdateUserAddressDto }),
    ).rejects.toThrow();

    await expect(
      pipe.transform(
        { countryCode: 'INVALID', latitude: 100 },
        { type: 'body', metatype: UpdateUserAddressDto },
      ),
    ).rejects.toThrow();
  });

  it('11. loads USER_MAX_ADDRESSES default and custom positive integer values', () => {
    const prev = process.env.USER_MAX_ADDRESSES;
    try {
      delete process.env.USER_MAX_ADDRESSES;
      expect(new AddressBookConfig().getMaxAddresses()).toBe(
        DEFAULT_USER_MAX_ADDRESSES,
      );

      process.env.USER_MAX_ADDRESSES = '25';
      expect(new AddressBookConfig().getMaxAddresses()).toBe(25);
    } finally {
      if (prev === undefined) {
        delete process.env.USER_MAX_ADDRESSES;
      } else {
        process.env.USER_MAX_ADDRESSES = prev;
      }
    }
  });

  it('12. throws on invalid USER_MAX_ADDRESSES configuration values and validates on Nest startup', async () => {
    for (const invalid of ['0', '-5', '1.5', 'ten', '10abc']) {
      expect(() => AddressBookConfig.validateMaxAddresses(invalid)).toThrow();
    }

    const prev = process.env.USER_MAX_ADDRESSES;
    try {
      process.env.USER_MAX_ADDRESSES = 'invalid';
      await expect(
        Test.createTestingModule({
          providers: [AddressBookConfig],
        }).compile(),
      ).rejects.toThrow();

      process.env.USER_MAX_ADDRESSES = '15';
      const mod = await Test.createTestingModule({
        providers: [AddressBookConfig],
      }).compile();
      await mod.init();
      expect(mod.get(AddressBookConfig).getMaxAddresses()).toBe(15);
      await mod.close();
    } finally {
      if (prev === undefined) {
        delete process.env.USER_MAX_ADDRESSES;
      } else {
        process.env.USER_MAX_ADDRESSES = prev;
      }
    }
  });

  it('validates ListUserAddressesQueryDto and serializes UserAddressResponseDto', async () => {
    const query = (await pipe.transform(
      { addressType: 'shipping' },
      { type: 'query', metatype: ListUserAddressesQueryDto },
    )) as ListUserAddressesQueryDto;
    expect(query.addressType).toBe(AddressType.SHIPPING);

    const entity = new UserAddress();
    entity.id = '11111111-1111-4111-8111-111111111111';
    entity.userId = '22222222-2222-4222-8222-222222222222';
    entity.label = 'Home';
    entity.addressType = AddressType.BOTH;
    entity.recipientName = 'Bhanuka Prabhath';
    entity.contactPhone = '+94771234567';
    entity.line1 = 'No. 25, Main Street';
    entity.line2 = null;
    entity.city = 'Welimada';
    entity.state = 'Uva Province';
    entity.postalCode = '90200';
    entity.countryCode = 'LK';
    entity.latitude = '6.906100';
    entity.longitude = '80.907200';
    entity.isDefault = true;
    entity.createdAt = new Date('2026-12-16T04:00:00.000Z');
    entity.updatedAt = new Date('2026-12-16T04:00:00.000Z');

    const res = UserAddressResponseDto.fromEntity(entity);
    expect(res.latitude).toBe(6.9061);
    expect(res.longitude).toBe(80.9072);
    expect(res.createdAt).toBe('2026-12-16T04:00:00.000Z');
  });
});
