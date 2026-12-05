import {
  closeDb,
  ensureStorageDirectories,
  getDb,
  runMigrations,
} from './db/connection.js';
import { seedDatabase } from './db/seed.js';
import { executionEngine } from './modules/engine/executionEngine.js';

ensureStorageDirectories();
const db = getDb();
runMigrations(db);
seedDatabase(db);

executionEngine.start();
console.log('[agency-worker] Background execution worker started.');

function shutdown() {
  executionEngine.stop();
  closeDb();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
