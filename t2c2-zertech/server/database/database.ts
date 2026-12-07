import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const migrationDir = fileURLToPath(new URL('./migrations/', import.meta.url));

export function openDatabase(dbPath = process.env.DB_PATH || './data/raksha.sqlite'): Database.Database {
  const resolvedPath = dbPath === ':memory:' ? dbPath : path.resolve(process.cwd(), dbPath);
  if (resolvedPath !== ':memory:') fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });

  const db = new Database(resolvedPath);
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  if (resolvedPath !== ':memory:') {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
  }

  migrateDatabase(db);
  return db;
}

export function migrateDatabase(db: Database.Database): void {
  const currentVersion = Number(db.pragma('user_version', { simple: true }));
  const migrations = [
    { version: 1, file: '001_initial.sql' },
  ];

  for (const migration of migrations) {
    if (currentVersion >= migration.version) continue;
    const sql = fs.readFileSync(path.join(migrationDir, migration.file), 'utf8');
    db.transaction(() => {
      db.exec(sql);
      db.pragma(`user_version = ${migration.version}`);
    })();
  }
}

export type AppDatabase = Database.Database;
