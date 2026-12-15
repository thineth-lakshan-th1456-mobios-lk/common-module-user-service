import { getRepositoryToken } from '@nestjs/typeorm';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { UsersController } from '../src/controllers/users.controller';
import { AccountVerificationConfig } from '../src/config/account-verification.config';
import { DatabaseService } from '../src/database/database.service';
import { OutboxEntity } from '../src/database/entities/outbox.entity';
import { UserEntity } from '../src/database/entities/user.entity';
import { OutboxService } from '../src/messaging/outbox/outbox.service';
import { AccountVerificationService } from '../src/services/account-verification.service';
import { UsersService } from '../src/services/users.service';
import { OBJECT_STORAGE } from '../src/storage/object-storage.interface';

describe('find_user_by_mobile RabbitMQ RPC Handler', () => {
  let controller: UsersController;
  let usersService: UsersService;
  let usersById: Map<string, { id: string; mobile_number: string | null; status: string; deleted_at: Date | null }>;
  let simulateDbError: boolean;

  beforeEach(async () => {
    usersById = new Map();
    simulateDbError = false;

    const dbMock = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        if (simulateDbError) {
          throw new Error('Connection terminated unexpectedly');
        }
        if (sql.includes('FROM users') && sql.includes('mobile_number = $1')) {
          const mobile = params[0] as string;
          const match = [...usersById.values()].find(
            (u) =>
              u.mobile_number === mobile &&
              u.status === 'ACTIVE' &&
              u.deleted_at === null,
          );
          return {
            rows: match ? [{ id: match.id }] : [],
            rowCount: match ? 1 : 0,
          };
        }
        return { rows: [], rowCount: 0 };
      }),
      withTransaction: jest.fn(),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [
        UsersService,
        { provide: DatabaseService, useValue: dbMock },
        { provide: DataSource, useValue: {} },
        { provide: getRepositoryToken(UserEntity), useValue: {} },
        { provide: getRepositoryToken(OutboxEntity), useValue: {} },
        { provide: 'AUTH_SERVICE', useValue: { send: jest.fn() } },
        { provide: OutboxService, useValue: { enqueue: jest.fn(), triggerImmediateFlush: jest.fn() } },
        { provide: AccountVerificationConfig, useValue: {} },
        { provide: AccountVerificationService, useValue: {} },
        { provide: OBJECT_STORAGE, useValue: {} },
      ],
    }).compile();

    controller = moduleRef.get(UsersController);
    usersService = moduleRef.get(UsersService);
  });

  function makeRmqContext() {
    const ack = jest.fn();
    const nack = jest.fn();
    const msg = { content: Buffer.from('{}') };
    const ctx = {
      getChannelRef: () => ({ ack, nack }),
      getMessage: () => msg,
    };
    return { ctx: ctx as never, ack, nack, msg };
  }

  it('finds an existing active user by normalized E.164 mobile number and returns minimal fields', async () => {
    usersById.set('u-1', {
      id: 'u-1',
      mobile_number: '+94771234567',
      status: 'ACTIVE',
      deleted_at: null,
    });
    const { ctx, ack, nack, msg } = makeRmqContext();

    const result = await controller.handleFindUserByMobile(
      { mobileNumber: '  +94771234567  ' },
      ctx,
    );

    expect(result).toEqual({ found: true, userId: 'u-1' });
    expect(Object.keys(result).sort()).toEqual(['found', 'userId']);
    expect(ack).toHaveBeenCalledWith(msg);
    expect(nack).not.toHaveBeenCalled();
  });

  it('finds a user by newly updated REQ-21 mobile number and not by old number', async () => {
    usersById.set('u-2', {
      id: 'u-2',
      mobile_number: '+94719998877',
      status: 'ACTIVE',
      deleted_at: null,
    });

    const oldLookup = await usersService.findActiveUserByMobile('+94770000000');
    const newLookup = await usersService.findActiveUserByMobile('+94719998877');

    expect(oldLookup).toEqual({ found: false });
    expect(newLookup).toEqual({ found: true, userId: 'u-2' });
  });

  it('returns { found: false } for unknown, deactivated, or soft-deleted users', async () => {
    usersById.set('u-deactivated', {
      id: 'u-deactivated',
      mobile_number: '+94771111111',
      status: 'DEACTIVATED',
      deleted_at: null,
    });
    usersById.set('u-deleted', {
      id: 'u-deleted',
      mobile_number: '+94772222222',
      status: 'ACTIVE',
      deleted_at: new Date(),
    });

    const { ctx, ack } = makeRmqContext();
    expect(
      await controller.handleFindUserByMobile({ mobileNumber: '+94779999999' }, ctx),
    ).toEqual({ found: false });
    expect(
      await controller.handleFindUserByMobile({ mobileNumber: '+94771111111' }, ctx),
    ).toEqual({ found: false });
    expect(
      await controller.handleFindUserByMobile({ mobileNumber: '+94772222222' }, ctx),
    ).toEqual({ found: false });
    expect(ack).toHaveBeenCalledTimes(3);
  });

  it('handles invalid payloads safely without crashing or querying DB', async () => {
    const payloads: Array<{ mobileNumber?: unknown } | undefined> = [
      undefined,
      {},
      { mobileNumber: null },
      { mobileNumber: 12345 },
      { mobileNumber: '' },
      { mobileNumber: '0771234567' },
    ];

    for (const payload of payloads) {
      const { ctx, ack, nack } = makeRmqContext();
      const res = await controller.handleFindUserByMobile(payload, ctx);
      expect(res).toEqual({ found: false });
      expect(ack).toHaveBeenCalledTimes(1);
      expect(nack).not.toHaveBeenCalled();
    }
  });

  it('nacks message without requeue and returns { found: false } on database error', async () => {
    simulateDbError = true;
    const { ctx, ack, nack, msg } = makeRmqContext();

    const res = await controller.handleFindUserByMobile(
      { mobileNumber: '+94771234567' },
      ctx,
    );

    expect(res).toEqual({ found: false });
    expect(ack).not.toHaveBeenCalled();
    expect(nack).toHaveBeenCalledWith(msg, false, false);
  });
});
