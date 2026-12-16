import { AccountSagaEntity } from './account-saga.entity';
import { OutboxEntity } from './outbox.entity';
import { ProcessedMessageEntity } from './processed-message.entity';
import { UserAddress } from './user-address.entity';
import { UserEntity } from './user.entity';

export {
  AccountSagaEntity,
  OutboxEntity,
  ProcessedMessageEntity,
  UserAddress,
  UserEntity,
};

export const USER_ENTITIES = [
  UserEntity,
  UserAddress,
  OutboxEntity,
  ProcessedMessageEntity,
  AccountSagaEntity,
];
