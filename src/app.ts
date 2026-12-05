import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import { env } from './config/env.js';
import { getDb } from './db/connection.js';
import { requireAuth } from './modules/auth/authMiddleware.js';
import authRouter from './modules/auth/authRouter.js';
import conversationsRouter from './modules/conversations/conversationsRouter.js';
import { executionEngine } from './modules/engine/executionEngine.js';
import notificationsRouter from './modules/notifications/notificationsRouter.js';
import ownerRouter from './modules/owner/ownerRouter.js';
import projectsRouter, { hydrateProjectForClient } from './modules/projects/projectsRouter.js';

export function createApp() {
  const app = express();

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );

  app.use(
    cors({
      origin: env.corsOrigins,
      credentials: true,
    }),
  );

  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());

  const authLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many authentication attempts, please wait a minute.' },
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'agency-backend',
      timestamp: new Date().toISOString(),
      worker: executionEngine.getStatus(),
    });
  });

  app.get('/api/ready', (_req, res) => {
    try {
      const db = getDb();
      db.prepare('SELECT 1').get();
      res.json({ ready: true });
    } catch {
      res.status(503).json({ ready: false });
    }
  });

  app.use('/api/auth', authLimiter, authRouter);
  app.use('/api/projects', projectsRouter);
  app.use('/api/conversations', conversationsRouter);
  app.use('/api/notifications', notificationsRouter);
  app.use('/api/owner', ownerRouter);

  // Unified client portal bootstrap endpoint
  app.get('/api/dashboard/summary', requireAuth, (req, res) => {
    const db = getDb();
    const user = req.authUser!;

    const projectRows =
      user.role === 'owner'
        ? (db
            .prepare('SELECT id FROM projects ORDER BY last_activity_at DESC')
            .all() as Array<{ id: string }>)
        : (db
            .prepare(
              'SELECT id FROM projects WHERE client_id = ? ORDER BY last_activity_at DESC',
            )
            .all(user.clientId ?? '') as Array<{ id: string }>);

    const projects = projectRows
      .map((r) => hydrateProjectForClient(r.id))
      .filter(Boolean);

    const convRows =
      user.role === 'owner'
        ? (db
            .prepare(
              `SELECT c.*, p.name AS project_name, p.code AS project_code FROM conversations c JOIN projects p ON p.id = c.project_id ORDER BY c.last_updated_at DESC`,
            )
            .all() as Array<Record<string, unknown>>)
        : (db
            .prepare(
              `SELECT c.*, p.name AS project_name, p.code AS project_code FROM conversations c JOIN projects p ON p.id = c.project_id WHERE p.client_id = ? ORDER BY c.last_updated_at DESC`,
            )
            .all(user.clientId ?? '') as Array<Record<string, unknown>>);

    const conversations = convRows.map((row) => {
      const msgs = db
        .prepare(
          'SELECT * FROM messages WHERE project_id = ? ORDER BY created_at ASC',
        )
        .all(row.project_id as string) as Array<Record<string, unknown>>;

      return {
        projectId: row.project_id as string,
        projectName: row.project_name as string,
        projectCode: row.project_code as string,
        status:
          row.status === 'awaiting_client'
            ? 'Awaiting Client'
            : row.status === 'resolved'
              ? 'Resolved'
              : 'Active',
        unreadCount: Number(row.unread_client_count ?? 0),
        lastMessagePreview: row.last_message_preview as string,
        lastUpdatedAt: row.last_updated_at as string,
        messages: msgs.map((m) => ({
          id: m.id as string,
          projectId: m.project_id as string,
          sender: m.sender_type as 'client' | 'agency',
          senderName: m.sender_name as string,
          kind: m.kind as 'text' | 'voice',
          content: m.content as string,
          timestamp: m.created_at as string,
          status: m.status as 'sent' | 'delivered' | 'read',
          voiceAttachment:
            m.kind === 'voice'
              ? {
                  id: (m.voice_file_id as string | null) ?? (m.id as string),
                  durationSeconds: Number(m.voice_duration_seconds ?? 5),
                  mimeType:
                    (m.voice_mime_type as string | null) ?? 'audio/wav',
                  audioUrl: m.voice_file_id
                    ? `/api/conversations/voice-files/${m.voice_file_id}`
                    : undefined,
                  waveformBars: m.voice_waveform_json
                    ? (JSON.parse(m.voice_waveform_json as string) as number[])
                    : [30, 50, 70, 45, 80, 60, 40, 55, 75, 45],
                  isPrototypeSample: Number(m.is_simulation ?? 0) === 1,
                  label:
                    (m.voice_label as string | null) ?? 'Voice Message',
                }
              : undefined,
        })),
      };
    });

    const notifs = db
      .prepare(
        `
        SELECT n.*, p.name AS project_name
        FROM notifications n
        LEFT JOIN projects p ON p.id = n.project_id
        WHERE n.user_id = ?
        ORDER BY n.created_at DESC
        LIMIT 30
      `,
      )
      .all(user.id) as Array<Record<string, unknown>>;

    const activities = (projects as Array<NonNullable<ReturnType<typeof hydrateProjectForClient>>>)
      .flatMap((p) =>
        p.updates.map((u) => ({
          id: u.id,
          projectId: p.id,
          projectName: p.name,
          title: u.title,
          detail: u.summary,
          timestamp: u.timestamp,
          kind: 'milestone' as const,
        })),
      )
      .sort(
        (a, b) =>
          new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
      )
      .slice(0, 15);

    res.json({
      user,
      projects,
      conversations,
      notifications: notifs.map((n) => ({
        id: n.id as string,
        title: n.title as string,
        description: n.description as string,
        projectId: (n.project_id as string | null) ?? '',
        projectName: (n.project_name as string | null) ?? 'Agency',
        targetRoute: n.target_route as string,
        timestamp: n.created_at as string,
        read: Boolean(n.read_at),
        severity: n.severity as string,
      })),
      activities,
    });
  });

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    if (err.message === 'Unsupported audio file type.') {
      res.status(400).json({ error: err.message });
      return;
    }
    res.status(500).json({
      error:
        env.nodeEnv === 'production'
          ? 'Internal server error'
          : err.message || 'Internal server error',
    });
  });

  return app;
}
