import http from 'node:http';
import { createApp } from './app.js';
import { env } from './config/env.js';
import {
  closeDb,
  ensureStorageDirectories,
  getDb,
  runMigrations,
} from './db/connection.js';
import { seedDatabase } from './db/seed.js';
import { executionEngine } from './modules/engine/executionEngine.js';
import { attachVoiceWebSocket } from './modules/voice/voiceWs.js';

ensureStorageDirectories();
const db = getDb();
runMigrations(db);
seedDatabase(db);

const app = createApp();
const server = http.createServer(app);
attachVoiceWebSocket(server);

if (env.embeddedWorker) {
  executionEngine.start();
}

server.listen(env.port, env.host, () => {
  console.log(
    `[agency-backend] Listening on http://${env.host}:${env.port} (embeddedWorker=${env.embeddedWorker})`,
  );
});

function shutdown() {
  executionEngine.stop();
  server.close(() => {
    closeDb();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
