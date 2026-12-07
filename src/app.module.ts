import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { buildUserDatabaseOptions } from './config/database.config';
import { UsersModule } from './users.module';

@Module({
  imports: [
    TypeOrmModule.forRootAsync({
      useFactory: () => buildUserDatabaseOptions(),
    }),
    UsersModule,
  ],
})
export class AppModule {}
