
import {
  Pool,
  types,
  type PoolClient,
  type PoolConfig,
  type QueryResult,
  type QueryResultRow,
} from 'pg';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type AppDatabase = Pool;
export type DbClient = PoolClient;

const migrationDir = fileURLToPath(
  new URL('./migrations/', import.meta.url)
);

const initialized = new WeakMap<Pool, Promise<void>>();

// Preserve the existing API's safe JavaScript integer IDs.
types.setTypeParser(20, (value) => {
  const id = Number(value);

  if (!Number.isSafeInteger(id)) {
    throw new Error(
      'A database integer exceeds the API safe-integer range.'
    );
  }

  return id;
});

export function openDatabase(
  connectionString = process.env.DATABASE_URL
): AppDatabase {
  if (!connectionString) {
    throw new Error(
      'DATABASE_URL must contain a valid PostgreSQL connection string.'
    );
  }

  return new Pool(createPoolConfig(connectionString));
}

export function createPoolConfig(
  connectionString: string,
  env: NodeJS.ProcessEnv = process.env
): PoolConfig {
  let url: URL;

  try {
    url = new URL(connectionString);
  } catch {
    throw new Error('DATABASE_URL is not a valid PostgreSQL URL.');
  }

  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !url.hostname ||
    !url.username ||
    !url.password
  ) {
    throw new Error(
      'DATABASE_URL must contain valid PostgreSQL connection credentials.'
    );
  }

  // Production must use Neon’s pooled endpoint. Enforce strict TLS in code
  // rather than relying on deployment platforms to preserve URL query options.
  if (env.NODE_ENV === 'production') {
    const hostname = url.hostname.toLowerCase();

    if (!hostname.endsWith('.neon.tech') || !hostname.includes('-pooler')) {
      throw new Error(
        'Production DATABASE_URL must use a Neon pooled PostgreSQL endpoint.'
      );
    }

    // pg-connection-string maps verify-full to certificate and hostname
    // verification. Preserve other Neon parameters such as channel_binding.
    url.searchParams.set('sslmode', 'verify-full');
  }

  // Prevent query parameters from overriding URL credentials.
  url.searchParams.delete('user');
  url.searchParams.delete('password');

  const max = Number(env.PG_POOL_MAX || 1);

  if (!Number.isInteger(max) || max < 1) {
    throw new Error('PG_POOL_MAX must be a positive integer.');
  }

  return {
    connectionString: url.toString(),
    max,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: env.NODE_ENV === 'test',
    keepAlive: true,
  };
}

export function initializeDatabase(
  db: AppDatabase
): Promise<void> {
  let pending = initialized.get(db);

  if (!pending) {
    pending = (async () => {
      try {
        let hasMigrationTable = false;
        try {
          await db.query('SELECT version FROM schema_migrations LIMIT 0');
          hasMigrationTable = true;
        } catch (error) {
          const code = error && typeof error === 'object' && 'code' in error
            ? error.code
            : undefined;
          const missingMigrationTable = error instanceof Error &&
            error.message.includes('relation "schema_migrations" does not exist');
          if (code !== '42P01' && !missingMigrationTable) throw error;
        }

        await transaction(db, async (client) => {
          const migrations = (await fs.readdir(migrationDir))
            .filter((file) => /^\d+_[a-z0-9_-]+\.sql$/i.test(file))
            .sort();

          for (const file of migrations) {
            const version = Number(file.match(/^(\d+)_/)?.[1]);
            if (hasMigrationTable) {
              const applied = await client.query(
                'SELECT version FROM schema_migrations WHERE version = $1',
                [version],
              );
              if (applied.rows.length > 0) continue;
            }
            const sql = await fs.readFile(path.join(migrationDir, file), 'utf8');
            await client.query(sql);
            await client.query(
              `INSERT INTO schema_migrations (version)
               VALUES ($1)
               ON CONFLICT (version) DO NOTHING`,
              [version],
            );
            hasMigrationTable = true;
          }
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

export async function transaction<T>(
  db: AppDatabase,
  work: (client: DbClient) => Promise<T>
): Promise<T> {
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

export async function queryOne<
  T extends QueryResultRow
>(
  db: AppDatabase,
  sql: string,
  values: unknown[] = []
): Promise<T | undefined> {
  const result: QueryResult<T> =
    await db.query<T>(sql, values);

  return result.rows[0];
}
