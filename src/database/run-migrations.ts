import { AppDataSource } from './data-source';

const USER_MIGRATION_LOCK_ID = 48291043;

async function main(): Promise<void> {
  await AppDataSource.initialize();
  const qr = AppDataSource.createQueryRunner();
  await qr.connect();

  try {
    await qr.query('SELECT pg_advisory_lock($1)', [USER_MIGRATION_LOCK_ID]);
    const executed = await AppDataSource.runMigrations();
    if (executed.length > 0) {
      console.log(
        `Applied user_db TypeORM migrations: ${executed.map((m) => m.name).join(', ')}`,
      );
    } else {
      console.log('user_db TypeORM schema is up to date (0 pending migrations)');
    }
  } finally {
    try {
      await qr.query('SELECT pg_advisory_unlock($1)', [USER_MIGRATION_LOCK_ID]);
    } catch {
      // Ignore unlock errors if connection already closed
    }
    await qr.release();
    await AppDataSource.destroy();
  }
}

main().catch((error) => {
  console.error('User database migration failed:', error);
  process.exit(1);
});
