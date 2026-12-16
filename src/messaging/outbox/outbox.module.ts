import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DatabaseService } from '../../database/database.service';
import { USER_ENTITIES } from '../../database/entities';
import { OutboxService } from './outbox.service';

@Module({
  imports: [TypeOrmModule.forFeature(USER_ENTITIES)],
  providers: [DatabaseService, OutboxService],
  exports: [DatabaseService, OutboxService],
})
export class OutboxModule {}
