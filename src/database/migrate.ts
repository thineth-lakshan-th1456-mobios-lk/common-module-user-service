import { Logger } from '@nestjs/common';
import { AppDataSource } from './data-source';

async function main() {
  const logger = new Logger('DatabaseMigrate');
  await AppDataSource.initialize();
  try {
    const executed = await AppDataSource.runMigrations();
    logger.log(
      `Database migrations completed successfully (${executed.length} executed)`,
    );
  } finally {
    await AppDataSource.destroy();
  }
}

main().catch((error) => {
  console.error('Migration failed:', error);
  process.exit(1);
});
