import { ensureStorageDirectories, getDb, runMigrations, closeDb } from './connection.js';

ensureStorageDirectories();
const db = getDb();
runMigrations(db);
console.log('Database migrations applied successfully.');
closeDb();
