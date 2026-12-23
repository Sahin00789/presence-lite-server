import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from './schema.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required for database-backed features.');
export const client = postgres(url, { max: 10, prepare: false });
export const db = drizzle(client, { schema });
