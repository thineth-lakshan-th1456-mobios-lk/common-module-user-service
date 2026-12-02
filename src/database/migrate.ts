import { Logger } from '@nestjs/common';
import { DatabaseService } from './database.service';

async function main() {
  const logger = new Logger('DatabaseMigrate');
  const db = new DatabaseService();
  try {
    await db.onModuleInit();
    logger.log('Database migrations completed successfully');
  } finally {
    await db.onModuleDestroy();
  }
}

main().catch((error) => {
  console.error('Migration failed:', error);
  process.exit(1);
});
