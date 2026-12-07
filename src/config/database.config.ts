import { join } from 'path';
import { DataSourceOptions } from 'typeorm';
import { USER_ENTITIES } from '../database/entities';

const isTsRuntime = __filename.endsWith('.ts');

/**
 * Builds TypeORM PostgreSQL options for user_service from DB_* variables or DATABASE_URL.
 */
export function buildUserDatabaseOptions(): DataSourceOptions {
  const hasDiscreteEnv = Boolean(
    process.env.DB_HOST ||
    process.env.DB_PORT ||
    process.env.DB_USERNAME ||
    process.env.DB_PASSWORD ||
    process.env.DB_DATABASE,
  );

  const connectionFields = hasDiscreteEnv
    ? {
        host: process.env.DB_HOST || 'localhost',
        port: Number(process.env.DB_PORT || 5432),
        username: process.env.DB_USERNAME || 'app',
        password: process.env.DB_PASSWORD || 'app',
        database: process.env.DB_DATABASE || 'user_db',
      }
    : process.env.DATABASE_URL
      ? { url: process.env.DATABASE_URL }
      : {
          host: 'localhost',
          port: 5432,
          username: 'app',
          password: 'app',
          database: 'user_db',
        };

  return {
    type: 'postgres',
    ...connectionFields,
    entities: USER_ENTITIES,
    migrations: [
      join(
        __dirname,
        '..',
        'database',
        'migrations',
        isTsRuntime ? '*.ts' : '*.js',
      ),
    ],
    migrationsTableName: 'typeorm_migrations',
    synchronize: false,
    migrationsRun: false,
    logging: process.env.TYPEORM_LOGGING === 'true',
  };
}
