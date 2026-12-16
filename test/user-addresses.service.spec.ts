import { HttpStatus } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { FindOperator } from 'typeorm';
import { AddressType } from '../src/common/enums/address-type.enum';
import { ApiErrorException } from '../src/common/errors/api-error.exception';
import { AddressBookConfig } from '../src/config/address-book.config';
import { UserAddress } from '../src/database/entities/user-address.entity';
import { UserEntity } from '../src/database/entities/user.entity';
import { UserAddressesService } from '../src/services/user-addresses.service';

describe('REQ-16 Phase 3: UserAddressesService', () => {
  let users: Map<string, UserEntity>;
  let addresses: Map<string, UserAddress>;
  let lockCalls: Array<{ id: string; lockMode: string }>;
  let simulateSaveError: Error | { driverError: { code: string; constraint: string } } | null;
  let globalRepoUsedInTx: boolean;
  let inTransaction: boolean;

  let addressRepositoryMock: Record<string, jest.Mock>;
  let userRepositoryMock: Record<string, jest.Mock>;
  let dataSourceMock: { transaction: jest.Mock };
  let service: UserAddressesService;

  const baseDto = {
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
  };

  function makeUser(id: string, status = 'ACTIVE', deletedAt: Date | null = null): UserEntity {
    const u = new UserEntity();
    u.id = id;
    u.name = 'Test User';
    u.email = `${id}@example.test`;
    u.credentialId = randomUUID();
    u.status = status;
    u.deletedAt = deletedAt;
    users.set(id, u);
    return u;
  }

  function matchWhere(row: UserAddress, where: Record<string, unknown>): boolean {
    for (const [k, v] of Object.entries(where)) {
      const actual = (row as unknown as Record<string, unknown>)[k];
      if (v instanceof FindOperator && v.type === 'not') {
        if (actual === v.value) return false;
      } else if (actual !== v) {
        return false;
      }
    }
    return true;
  }

  function sortRows(
    rows: UserAddress[],
    order?: Record<string, 'ASC' | 'DESC'>,
  ): UserAddress[] {
    if (!order) return rows;
    return [...rows].sort((a, b) => {
      for (const [key, dir] of Object.entries(order)) {
        const av = (a as unknown as Record<string, unknown>)[key];
        const bv = (b as unknown as Record<string, unknown>)[key];
        const aVal = av instanceof Date ? av.getTime() : av;
        const bVal = bv instanceof Date ? bv.getTime() : bv;
        if (aVal === bVal) continue;
        const cmp = (aVal as number | string | boolean) > (bVal as number | string | boolean) ? 1 : -1;
        return dir === 'DESC' ? -cmp : cmp;
      }
      return 0;
    });
  }

  beforeEach(() => {
    process.env.USER_MAX_ADDRESSES = '3';
    users = new Map();
    addresses = new Map();
    lockCalls = [];
    simulateSaveError = null;
    globalRepoUsedInTx = false;
    inTransaction = false;

    const makeManager = () => ({
      findOne: jest.fn(async (entity: unknown, opts: { where: Record<string, unknown>; lock?: { mode: string }; order?: Record<string, 'ASC' | 'DESC'> }) => {
        if (entity === UserEntity) {
          const id = opts.where.id as string;
          if (opts.lock?.mode) {
            lockCalls.push({ id, lockMode: opts.lock.mode });
          }
          return users.get(id) ?? null;
        }
        if (entity === UserAddress) {
          const matching = sortRows(
            [...addresses.values()].filter((a) => matchWhere(a, opts.where)),
            opts.order,
          );
          return matching[0] ?? null;
        }
        return null;
      }),
      count: jest.fn(async (_entity: unknown, opts: { where: Record<string, unknown> }) => {
        return [...addresses.values()].filter((a) => matchWhere(a, opts.where)).length;
      }),
      update: jest.fn(async (_entity: unknown, where: Record<string, unknown>, partial: Partial<UserAddress>) => {
        for (const row of addresses.values()) {
          if (matchWhere(row, where)) {
            Object.assign(row, partial, { updatedAt: new Date() });
          }
        }
        return { affected: 1 };
      }),
      create: jest.fn((_entity: unknown, data: Partial<UserAddress>) => {
        const row = new UserAddress();
        Object.assign(row, data);
        return row;
      }),
      save: jest.fn(async (_entity: unknown, row: UserAddress) => {
        if (simulateSaveError) {
          const err = simulateSaveError;
          simulateSaveError = null;
          throw err;
        }
        if (!row.id) {
          row.id = randomUUID();
        }
        const now = row.createdAt ?? new Date(Date.now() + addresses.size * 10);
        row.createdAt = now;
        row.updatedAt = new Date();
        addresses.set(row.id, { ...row });
        return addresses.get(row.id)!;
      }),
      delete: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
        for (const [id, row] of addresses.entries()) {
          if (matchWhere(row, where)) {
            addresses.delete(id);
          }
        }
        return { affected: 1 };
      }),
    });

    addressRepositoryMock = {
      find: jest.fn(async (opts: { where: Record<string, unknown>; order?: Record<string, 'ASC' | 'DESC'> }) => {
        if (inTransaction) globalRepoUsedInTx = true;
        return sortRows(
          [...addresses.values()].filter((a) => matchWhere(a, opts.where)),
          opts.order,
        );
      }),
      findOne: jest.fn(async (opts: { where: Record<string, unknown> }) => {
        if (inTransaction) globalRepoUsedInTx = true;
        return [...addresses.values()].find((a) => matchWhere(a, opts.where)) ?? null;
      }),
    };

    userRepositoryMock = {
      findOne: jest.fn(async (opts: { where: { id: string } }) => {
        return users.get(opts.where.id) ?? null;
      }),
    };

    dataSourceMock = {
      transaction: jest.fn(async (fn: (manager: unknown) => Promise<unknown>) => {
        const snapshot = new Map(
          [...addresses.entries()].map(([k, v]) => [k, { ...v }]),
        );
        inTransaction = true;
        try {
          return await fn(makeManager());
        } catch (err) {
          addresses = snapshot;
          throw err;
        } finally {
          inTransaction = false;
        }
      }),
    };

    service = new UserAddressesService(
      addressRepositoryMock as never,
      userRepositoryMock as never,
      dataSourceMock as never,
      new AddressBookConfig(),
    );
  });

  afterEach(() => {
    delete process.env.USER_MAX_ADDRESSES;
  });

  describe('Create Address', () => {
    it('automatically sets first address as default regardless of supplied isDefault=false', async () => {
      const userId = randomUUID();
      makeUser(userId);

      const created = await service.createAddress(userId, {
        ...baseDto,
        isDefault: false,
      });

      expect(created.isDefault).toBe(true);
      expect(created.userId).toBe(userId);
      expect(lockCalls).toEqual([{ id: userId, lockMode: 'pessimistic_write' }]);
      expect(globalRepoUsedInTx).toBe(false);
    });

    it('preserves existing default when isDefault is omitted/false, and switches when isDefault=true', async () => {
      const userId = randomUUID();
      makeUser(userId);

      const first = await service.createAddress(userId, baseDto);
      const second = await service.createAddress(userId, {
        ...baseDto,
        label: 'Office',
        isDefault: false,
      });

      expect(first.isDefault).toBe(true);
      expect(second.isDefault).toBe(false);
      expect(addresses.get(first.id)!.isDefault).toBe(true);

      const third = await service.createAddress(userId, {
        ...baseDto,
        label: 'Parents',
        isDefault: true,
      });

      expect(third.isDefault).toBe(true);
      expect(addresses.get(first.id)!.isDefault).toBe(false);
    });

    it('enforces USER_MAX_ADDRESSES limit inside transaction', async () => {
      const userId = randomUUID();
      makeUser(userId);

      await service.createAddress(userId, { ...baseDto, label: 'A1' });
      await service.createAddress(userId, { ...baseDto, label: 'A2' });
      await service.createAddress(userId, { ...baseDto, label: 'A3' });

      await expect(
        service.createAddress(userId, { ...baseDto, label: 'A4' }),
      ).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
        code: 'MAX_ADDRESSES_EXCEEDED',
      });
    });

    it('rejects missing or non-ACTIVE user and rolls back on failure', async () => {
      await expect(
        service.createAddress(randomUUID(), baseDto),
      ).rejects.toMatchObject({ status: HttpStatus.NOT_FOUND });

      const inactiveId = randomUUID();
      makeUser(inactiveId, 'DEACTIVATED');
      await expect(
        service.createAddress(inactiveId, baseDto),
      ).rejects.toMatchObject({ status: HttpStatus.CONFLICT });

      const userId = randomUUID();
      makeUser(userId);
      await service.createAddress(userId, baseDto);
      simulateSaveError = new Error('Disk full');

      await expect(
        service.createAddress(userId, { ...baseDto, label: 'Rollback', isDefault: true }),
      ).rejects.toThrow('Disk full');

      expect(addresses.size).toBe(1);
      expect([...addresses.values()][0].isDefault).toBe(true);
    });
  });

  describe('Get Addresses', () => {
    it('lists addresses ordered by default DESC then createdAt DESC, supports type filtering and empty array', async () => {
      const userId = randomUUID();
      makeUser(userId);

      expect(await service.getAddresses(userId)).toEqual([]);

      const a1 = await service.createAddress(userId, {
        ...baseDto,
        label: 'Ship',
        addressType: AddressType.SHIPPING,
      });
      const a2 = await service.createAddress(userId, {
        ...baseDto,
        label: 'Bill',
        addressType: AddressType.BILLING,
      });
      const a3 = await service.createAddress(userId, {
        ...baseDto,
        label: 'Both',
        addressType: AddressType.BOTH,
      });

      const all = await service.getAddresses(userId);
      expect(all.map((a) => a.id)).toEqual([a1.id, a3.id, a2.id]);

      expect((await service.getAddresses(userId, AddressType.SHIPPING)).map((a) => a.id)).toEqual([a1.id]);
      expect((await service.getAddresses(userId, AddressType.BILLING)).map((a) => a.id)).toEqual([a2.id]);
      expect((await service.getAddressesByUserId(userId, AddressType.BOTH)).map((a) => a.id)).toEqual([a3.id]);
    });

    it('gets single address by (userId, addressId) and returns 404 for missing or other user address', async () => {
      const u1 = randomUUID();
      const u2 = randomUUID();
      makeUser(u1);
      makeUser(u2);

      const addr = await service.createAddress(u1, baseDto);
      expect((await service.getAddressById(u1, addr.id)).id).toBe(addr.id);
      expect((await service.getAddressByIdForUser(u1, addr.id)).id).toBe(addr.id);

      await expect(
        service.getAddressById(u1, randomUUID()),
      ).rejects.toMatchObject({ status: HttpStatus.NOT_FOUND });

      await expect(
        service.getAddressById(u2, addr.id),
      ).rejects.toMatchObject({ status: HttpStatus.NOT_FOUND });
    });
  });

  describe('Update & Set Default', () => {
    it('updates supplied fields only, handles default promotion/preservation, and enforces ownership', async () => {
      const u1 = randomUUID();
      const u2 = randomUUID();
      makeUser(u1);
      makeUser(u2);

      const a1 = await service.createAddress(u1, { ...baseDto, label: 'First' });
      const a2 = await service.createAddress(u1, { ...baseDto, label: 'Second', isDefault: false });

      const patched = await service.updateAddress(u1, a2.id, {
        label: 'Updated Second',
        addressType: AddressType.SHIPPING,
      });
      expect(patched.label).toBe('Updated Second');
      expect(patched.addressType).toBe(AddressType.SHIPPING);
      expect(patched.city).toBe('Welimada');
      expect(patched.isDefault).toBe(false);

      // Set default via update
      const nowDefault = await service.updateAddress(u1, a2.id, { isDefault: true });
      expect(nowDefault.isDefault).toBe(true);
      expect(addresses.get(a1.id)!.isDefault).toBe(false);

      // Unset default -> promotes remaining most recent address (a1)
      const unset = await service.updateAddress(u1, a2.id, { isDefault: false });
      expect(unset.isDefault).toBe(false);
      expect(addresses.get(a1.id)!.isDefault).toBe(true);

      // Unauthorized ownership check
      await expect(
        service.updateAddress(u2, a1.id, { label: 'Hijack' }),
      ).rejects.toMatchObject({ status: HttpStatus.NOT_FOUND });
    });

    it('keeps current address as default if unsetting default when no alternative exists', async () => {
      const userId = randomUUID();
      makeUser(userId);

      const only = await service.createAddress(userId, baseDto);
      const updated = await service.updateAddress(userId, only.id, { isDefault: false });
      expect(updated.isDefault).toBe(true);
    });

    it('switches default idempotently via setDefaultAddress and returns 404 when missing', async () => {
      const userId = randomUUID();
      makeUser(userId);

      const a1 = await service.createAddress(userId, { ...baseDto, label: 'A1' });
      const a2 = await service.createAddress(userId, { ...baseDto, label: 'A2' });

      const switched = await service.setDefaultAddress(userId, a2.id);
      expect(switched.isDefault).toBe(true);
      expect(addresses.get(a1.id)!.isDefault).toBe(false);

      const idempotent = await service.setDefaultAddress(userId, a2.id);
      expect(idempotent.isDefault).toBe(true);

      await expect(
        service.setDefaultAddress(userId, randomUUID()),
      ).rejects.toMatchObject({ status: HttpStatus.NOT_FOUND });
    });
  });

  describe('Delete & Concurrency', () => {
    it('deletes non-default preserving default, deletes default promoting newest remaining, and deletes last cleanly', async () => {
      const u1 = randomUUID();
      const u2 = randomUUID();
      makeUser(u1);
      makeUser(u2);

      const a1 = await service.createAddress(u1, { ...baseDto, label: 'A1' });
      const a2 = await service.createAddress(u1, { ...baseDto, label: 'A2' });
      const a3 = await service.createAddress(u1, { ...baseDto, label: 'A3' });

      // Delete non-default a2 -> a1 stays default
      await service.deleteAddress(u1, a2.id);
      expect(addresses.has(a2.id)).toBe(false);
      expect(addresses.get(a1.id)!.isDefault).toBe(true);

      // Delete default a1 -> promotes most recent remaining (a3)
      await service.deleteAddress(u1, a1.id);
      expect(addresses.get(a3.id)!.isDefault).toBe(true);

      // Reject deleting another user's address
      await expect(service.deleteAddress(u2, a3.id)).rejects.toMatchObject({
        status: HttpStatus.NOT_FOUND,
      });

      // Delete last address
      await service.deleteAddress(u1, a3.id);
      expect(addresses.size).toBe(0);

      // Missing address -> 404
      await expect(service.deleteAddress(u1, a3.id)).rejects.toMatchObject({
        status: HttpStatus.NOT_FOUND,
      });
    });

    it('maps PostgreSQL uq_user_default_address 23505 violation to 409 Conflict', async () => {
      const userId = randomUUID();
      makeUser(userId);

      simulateSaveError = {
        driverError: {
          code: '23505',
          constraint: 'uq_user_default_address',
        },
      };

      await expect(service.createAddress(userId, baseDto)).rejects.toBeInstanceOf(
        ApiErrorException,
      );
    });
  });
});
