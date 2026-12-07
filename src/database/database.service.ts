import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import { DataSource } from 'typeorm';

@Injectable()
export class DatabaseService implements OnModuleInit {
  private readonly logger = new Logger(DatabaseService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.dataSource.query('SELECT 1');
    this.logger.log('Connected to user_db via TypeORM');
  }

  /**
   * Executes a parameterized query through TypeORM's DataSource.
   */
  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<QueryResult<T>> {
    const qr = this.dataSource.createQueryRunner();
    try {
      const res = await qr.query(text, params, true);
      const rows = (res.records ?? []) as T[];
      return {
        rows,
        rowCount: res.affected ?? rows.length,
      } as QueryResult<T>;
    } finally {
      await qr.release();
    }
  }

  /**
   * Executes a callback inside a PostgreSQL transaction managed by TypeORM QueryRunner.
   */
  async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();

    const clientAdapter = {
      query: async <R extends QueryResultRow = QueryResultRow>(
        text: string,
        params: unknown[] = [],
      ): Promise<QueryResult<R>> => {
        const res = await qr.query(text, params, true);
        const rows = (res.records ?? []) as R[];
        return {
          rows,
          rowCount: res.affected ?? rows.length,
        } as QueryResult<R>;
      },
    } as unknown as PoolClient;

    try {
      const result = await fn(clientAdapter);
      await qr.commitTransaction();
      return result;
    } catch (error) {
      if (qr.isTransactionActive) {
        await qr.rollbackTransaction();
      }
      throw error;
    } finally {
      await qr.release();
    }
  }
}
