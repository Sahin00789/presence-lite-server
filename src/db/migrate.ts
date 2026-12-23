import 'dotenv/config';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { client, db } from './index.js';

try { await migrate(db, { migrationsFolder: './drizzle' }); }
finally { await client.end(); }
