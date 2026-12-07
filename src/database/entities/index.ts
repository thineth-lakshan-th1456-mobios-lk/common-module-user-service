import { AccountSagaEntity } from './account-saga.entity';
import { OutboxEntity } from './outbox.entity';
import { ProcessedMessageEntity } from './processed-message.entity';
import { UserEntity } from './user.entity';

export { AccountSagaEntity, OutboxEntity, ProcessedMessageEntity, UserEntity };

export const USER_ENTITIES = [
  UserEntity,
  OutboxEntity,
  ProcessedMessageEntity,
  AccountSagaEntity,
];
