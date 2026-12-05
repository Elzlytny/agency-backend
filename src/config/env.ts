import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config();

const cwd = process.cwd();

export const env = {
  port: Number(process.env.PORT ?? 4000),
  host: process.env.HOST ?? '127.0.0.1',
  nodeEnv: process.env.NODE_ENV ?? 'development',
  corsOrigins: (
    process.env.CORS_ORIGINS ??
    'http://localhost:5173,http://127.0.0.1:5173,http://localhost:5174,http://127.0.0.1:5174'
  )
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  databasePath: path.resolve(
    cwd,
    process.env.DATABASE_PATH ?? './storage/agency.db',
  ),
  storageRoot: path.resolve(cwd, process.env.STORAGE_ROOT ?? './storage'),
  sessionSecret:
    process.env.SESSION_SECRET ?? 'dev-change-this-session-secret-in-production',
  encryptionKey:
    process.env.ENCRYPTION_KEY ?? 'dev-change-this-32-byte-aes-key-prod',
  embeddedWorker: (process.env.EMBEDDED_WORKER ?? 'true') !== 'false',
  workerPollMs: Number(process.env.WORKER_POLL_MS ?? 900),
  taskTimeoutMs: Number(process.env.TASK_TIMEOUT_MS ?? 60000),
  openAiApiKey: process.env.OPENAI_API_KEY ?? '',
  geminiApiKey: process.env.GEMINI_API_KEY ?? '',
  voiceProvider: process.env.VOICE_PROVIDER ?? 'browser-simulation',
} as const;
