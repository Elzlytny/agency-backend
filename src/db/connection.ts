import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { env } from '../config/env.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let dbInstance: Database.Database | null = null;

export function ensureStorageDirectories(root = env.storageRoot): void {
  const dirs = [
    root,
    path.join(root, 'workspaces'),
    path.join(root, 'deliverables'),
    path.join(root, 'uploads', 'audio'),
  ];
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function getDb(customPath?: string): Database.Database {
  if (dbInstance) return dbInstance;

  const targetPath = customPath ?? env.databasePath;
  if (targetPath !== ':memory:') {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  }

  const db = new Database(targetPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  dbInstance = db;
  return db;
}

export function runMigrations(db = getDb()): void {
  const localMigrations = path.join(__dirname, 'migrations');
  const fallbackMigrations = path.resolve(__dirname, '../../src/db/migrations');
  const migrationsDir = fs.existsSync(localMigrations)
    ? localMigrations
    : fallbackMigrations;
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const checkStmt = db.prepare(
    'SELECT 1 FROM schema_migrations WHERE version = ?',
  );
  const insertStmt = db.prepare(
    'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)',
  );

  for (const file of files) {
    const alreadyApplied = checkStmt.get(file);
    if (alreadyApplied) continue;

    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    const apply = db.transaction(() => {
      db.exec(sql);
      insertStmt.run(file, new Date().toISOString());
    });
    apply();
  }
}

export function closeDb(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}
