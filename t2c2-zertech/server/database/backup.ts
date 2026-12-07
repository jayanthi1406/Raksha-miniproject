import fs from 'node:fs';
import path from 'node:path';
import { openDatabase } from './database.js';

const target = process.argv[2] || process.env.DB_BACKUP_PATH;
if (!target) {
  console.error('Provide a backup destination as an argument or set DB_BACKUP_PATH.');
  process.exit(1);
}

const absoluteTarget = path.resolve(process.cwd(), target);
fs.mkdirSync(path.dirname(absoluteTarget), { recursive: true });
const db = openDatabase();
try {
  await db.backup(absoluteTarget);
  console.log('Database backup completed.');
} finally {
  db.close();
}
