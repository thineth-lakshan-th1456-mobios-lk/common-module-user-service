import 'dotenv/config';
import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { buildUserDatabaseOptions } from '../config/database.config';

export const AppDataSource = new DataSource(buildUserDatabaseOptions());
