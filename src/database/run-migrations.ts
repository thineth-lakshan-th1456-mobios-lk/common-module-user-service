import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { AppDataSource } from './data-source';

const USER_MIGRATION_LOCK_ID = 48291043;

async function applySqlMigrations(
  qr: ReturnType<typeof AppDataSource.createQueryRunner>,
): Promise<string[]> {
  const migrationsDir = join(__dirname, 'migrations');
  if (!existsSync(migrationsDir)) {
    return [];
  }

  const sqlFiles = readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort();
  if (sqlFiles.length === 0) {
    return [];
  }

  await qr.query(`
    CREATE TABLE IF NOT EXISTS sql_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const appliedRows = (await qr.query(
    'SELECT filename FROM sql_migrations',
  )) as Array<{ filename: string }>;
  const applied = new Set(appliedRows.map((row) => row.filename));
  const newlyApplied: string[] = [];

  for (const file of sqlFiles) {
    if (applied.has(file)) {
      continue;
    }
    const sql = readFileSync(join(migrationsDir, file), 'utf8');
    await qr.startTransaction();
    try {
      await qr.query(sql);
      await qr.query(
        'INSERT INTO sql_migrations (filename) VALUES ($1)',
        [file],
      );
      await qr.commitTransaction();
      newlyApplied.push(file);
    } catch (error) {
      await qr.rollbackTransaction();
      throw error;
    }
  }

  return newlyApplied;
}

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

    const sqlExecuted = await applySqlMigrations(qr);
    if (sqlExecuted.length > 0) {
      console.log(
        `Applied user_db SQL migrations: ${sqlExecuted.join(', ')}`,
      );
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
