import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { buildUserDatabaseOptions } from './database/database.config';
import { UsersModule } from './users/users.module';

@Module({
  imports: [
    TypeOrmModule.forRootAsync({
      useFactory: () => buildUserDatabaseOptions(),
    }),
    UsersModule,
  ],
})
export class AppModule {}
