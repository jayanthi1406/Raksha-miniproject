import { Pool, types, type PoolClient, type PoolConfig, type QueryResult, type QueryResultRow } from 'pg';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type AppDatabase = Pool;
export type DbClient = PoolClient;
const migrationDir = fileURLToPath(new URL('./migrations/', import.meta.url));
const initialized = new WeakMap<Pool, Promise<void>>();

// The existing JSON API represents SQLite integer IDs as JavaScript numbers.
types.setTypeParser(20, (value) => {
  const id = Number(value);
  if (!Number.isSafeInteger(id)) throw new Error('A database integer exceeds the API safe-integer range.');
  return id;
});

export function openDatabase(connectionString = process.env.DATABASE_URL): AppDatabase {
  if (!connectionString) throw new Error('DATABASE_URL must be configured. Use the Supabase PostgreSQL connection pooler URL.');
  return new Pool(createPoolConfig(connectionString));
}

export function createPoolConfig(connectionString: string, env: NodeJS.ProcessEnv = process.env): PoolConfig {
  const isProduction = env.NODE_ENV === 'production';
  let sanitizedConnectionString = connectionString;
  let ssl: PoolConfig['ssl'];

  const ca = env.SUPABASE_DB_CA_CERT?.replace(/\\n/g, '\n').trim();
  if (isProduction || ca) {
    if (!ca && isProduction) throw new Error('SUPABASE_DB_CA_CERT must contain the Supabase database root certificate in production.');

    // pg-connection-string lets query parameters override URL authority credentials
    // and replaces the explicit `ssl` option when SSL query parameters are present.
    // Supabase supplies credentials in URL userinfo, so discard stale overrides.
    const url = new URL(connectionString);
    if (!url.hostname.toLowerCase().endsWith('.pooler.supabase.com') || (url.port && url.port !== '5432')) {
      throw new Error('DATABASE_URL must use the Supabase Session Pooler on port 5432 in production.');
    }
    if (!/^postgres\.[a-z0-9]+$/i.test(decodeURIComponent(url.username))) {
      throw new Error('DATABASE_URL must use the complete Supabase Session Pooler username: postgres.<PROJECT_REF>.');
    }
    for (const parameter of ['user', 'password', 'ssl', 'sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'sslnegotiation', 'uselibpqcompat']) {
      url.searchParams.delete(parameter);
    }
    sanitizedConnectionString = url.toString();
    if (ca) ssl = { ca, rejectUnauthorized: true };
  }

  return {
    connectionString: sanitizedConnectionString,
    ssl,
    max: Number(env.PG_POOL_MAX) || 1,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: env.NODE_ENV === 'test',
  };
}

export function initializeDatabase(db: AppDatabase): Promise<void> {
  let pending = initialized.get(db);
  if (!pending) {
    pending = (async () => {
      try {
        const sql = await fs.readFile(path.join(migrationDir, '001_initial.sql'), 'utf8');
        await transaction(db, async (client) => {
          await client.query(sql);
          await client.query('INSERT INTO schema_migrations (version) VALUES (1) ON CONFLICT (version) DO NOTHING');
        });
      } catch (error) {
        initialized.delete(db);
        throw error;
      }
    })();
    initialized.set(db, pending);
  }
  return pending;
}

export async function transaction<T>(db: AppDatabase, work: (client: DbClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function queryOne<T extends QueryResultRow>(db: AppDatabase, sql: string, values: unknown[] = []): Promise<T | undefined> {
  const result: QueryResult<T> = await db.query<T>(sql, values);
  return result.rows[0];
}
