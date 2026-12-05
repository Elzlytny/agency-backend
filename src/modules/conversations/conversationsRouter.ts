import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import { v4 as uuid } from 'uuid';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { getDb } from '../../db/connection.js';
import { businessAnalystService } from '../agents/businessAnalystService.js';
import { recordAuditEvent } from '../audit/auditService.js';
import {
  requireAuth,
  requireProjectAccess,
  requireRole,
} from '../auth/authMiddleware.js';
import { notifyProjectClient } from '../notifications/notificationService.js';

const router = Router();

const ALLOWED_AUDIO_MIMES = new Set([
  'audio/webm',
  'audio/ogg',
  'audio/wav',
  'audio/wave',
  'audio/mpeg',
  'audio/mp4',
  'audio/aac',
]);

const audioStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    const dir = path.join(env.storageRoot, 'uploads', 'audio');
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname) || '.webm';
    cb(null, `voice-${uuid()}${ext.replace(/[^a-zA-Z0-9.]/g, '')}`);
  },
});

const uploadAudio = multer({
  storage: audioStorage,
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_AUDIO_MIMES.has(file.mimetype.split(';')[0])) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported audio file type.'));
    }
  },
});

const sendTextSchema = z.object({
  content: z.string().trim().min(1).max(4000),
});

function hydrateConversation(projectId: string) {
  const db = getDb();
  const row = db
    .prepare(
      `
      SELECT c.*, p.name AS project_name, p.code AS project_code
      FROM conversations c
      JOIN projects p ON p.id = c.project_id
      WHERE c.project_id = ?
    `,
    )
    .get(projectId) as Record<string, unknown> | undefined;

  if (!row) return null;

  const messages = db
    .prepare(
      `SELECT * FROM messages WHERE project_id = ? ORDER BY created_at ASC`,
    )
    .all(projectId) as Array<Record<string, unknown>>;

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
    unreadOwnerCount: Number(row.unread_owner_count ?? 0),
    lastMessagePreview: row.last_message_preview as string,
    lastUpdatedAt: row.last_updated_at as string,
    messages: messages.map((m) => ({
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
              mimeType: (m.voice_mime_type as string | null) ?? 'audio/wav',
              audioUrl: m.voice_file_id
                ? `/api/conversations/voice-files/${m.voice_file_id}`
                : undefined,
              waveformBars: m.voice_waveform_json
                ? (JSON.parse(m.voice_waveform_json as string) as number[])
                : [30, 50, 70, 45, 80, 60, 40, 55, 75, 45],
              isPrototypeSample: Number(m.is_simulation ?? 0) === 1,
              label: (m.voice_label as string | null) ?? 'Voice Message',
            }
          : undefined,
    })),
  };
}

router.use(requireAuth);

router.get('/', (req, res) => {
  const db = getDb();
  const user = req.authUser!;
  const rows =
    user.role === 'owner'
      ? (db
          .prepare(
            `SELECT c.project_id FROM conversations c ORDER BY c.last_updated_at DESC`,
          )
          .all() as Array<{ project_id: string }>)
      : (db
          .prepare(
            `
            SELECT c.project_id
            FROM conversations c
            JOIN projects p ON p.id = c.project_id
            WHERE p.client_id = ?
            ORDER BY c.last_updated_at DESC
          `,
          )
          .all(user.clientId ?? '') as Array<{ project_id: string }>);

  res.json({
    conversations: rows
      .map((r) => hydrateConversation(r.project_id))
      .filter(Boolean),
  });
});

router.get('/:projectId', requireProjectAccess, (req, res) => {
  const conv = hydrateConversation(String(req.params.projectId));
  if (!conv) {
    res.status(404).json({ error: 'Conversation not found' });
    return;
  }
  res.json({ conversation: conv });
});

router.post('/:projectId/read', requireProjectAccess, (req, res) => {
  const db = getDb();
  const user = req.authUser!;
  const projectId = String(req.params.projectId);

  if (user.role === 'client') {
    db.prepare(
      `UPDATE conversations SET unread_client_count = 0 WHERE project_id = ?`,
    ).run(projectId);
    db.prepare(
      `UPDATE messages SET status = 'read' WHERE project_id = ? AND sender_type = 'agency'`,
    ).run(projectId);
  } else {
    db.prepare(
      `UPDATE conversations SET unread_owner_count = 0 WHERE project_id = ?`,
    ).run(projectId);
  }

  res.json({ conversation: hydrateConversation(projectId) });
});

router.post(
  '/:projectId/messages',
  requireProjectAccess,
  async (req, res) => {
    const parsed = sendTextSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Message content cannot be empty.' });
      return;
    }

    const projectId = String(req.params.projectId);
    const user = req.authUser!;
    const db = getDb();
    const conv = db
      .prepare('SELECT id FROM conversations WHERE project_id = ?')
      .get(projectId) as { id: string } | undefined;

    if (!conv) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }

    const now = new Date().toISOString();
    const senderType = user.role === 'owner' ? 'agency' : 'client';
    const senderName =
      user.role === 'owner' ? 'Your Business Analyst' : user.name;

    db.transaction(() => {
      db.prepare(`
        INSERT INTO messages (
          id, conversation_id, project_id, sender_type, sender_user_id, sender_name,
          kind, content, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'text', ?, 'delivered', ?)
      `).run(
        `msg-${uuid()}`,
        conv.id,
        projectId,
        senderType,
        user.id,
        senderName,
        parsed.data.content,
        now,
      );

      db.prepare(`
        UPDATE conversations
        SET last_message_preview = ?,
            last_updated_at = ?,
            unread_owner_count = CASE WHEN ? = 'client' THEN unread_owner_count + 1 ELSE unread_owner_count END,
            unread_client_count = CASE WHEN ? = 'agency' THEN unread_client_count + 1 ELSE 0 END
        WHERE id = ?
      `).run(parsed.data.content, now, senderType, senderType, conv.id);
    })();

    if (senderType === 'client') {
      await businessAnalystService.respondToClientMessage(
        projectId,
        parsed.data.content,
      );
    } else {
      notifyProjectClient(projectId, {
        title: 'New message from your analyst',
        description: parsed.data.content.slice(0, 100),
        targetRoute: `/projects/${projectId}/conversation`,
        severity: 'info',
      });
    }

    res.status(201).json({ conversation: hydrateConversation(projectId) });
  },
);

router.post(
  '/:projectId/voice',
  requireProjectAccess,
  uploadAudio.single('audio'),
  async (req, res) => {
    const projectId = String(req.params.projectId);
    const user = req.authUser!;
    const db = getDb();
    const conv = db
      .prepare('SELECT id FROM conversations WHERE project_id = ?')
      .get(projectId) as { id: string } | undefined;

    if (!conv) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }

    const durationSeconds = Math.max(
      1,
      Math.min(600, Number(req.body?.durationSeconds ?? 5)),
    );
    const isSimulation = req.body?.isSimulation === 'true' ? 1 : 0;
    const label =
      typeof req.body?.label === 'string' && req.body.label.trim()
        ? req.body.label.trim().slice(0, 80)
        : 'Voice Message';
    const waveform = req.body?.waveform
      ? String(req.body.waveform)
      : JSON.stringify([32, 54, 76, 48, 84, 62, 42, 70, 58, 38]);

    let fileId: string | null = null;
    let mimeType = 'audio/wav';

    if (req.file) {
      fileId = req.file.filename;
      mimeType = req.file.mimetype;
    }

    const now = new Date().toISOString();
    const content = `Voice message (${Math.floor(durationSeconds / 60)}:${String(durationSeconds % 60).padStart(2, '0')})`;

    db.transaction(() => {
      db.prepare(`
        INSERT INTO messages (
          id, conversation_id, project_id, sender_type, sender_user_id, sender_name,
          kind, content, status, voice_file_id, voice_duration_seconds, voice_mime_type,
          voice_waveform_json, voice_label, is_simulation, created_at
        ) VALUES (?, ?, ?, 'client', ?, ?, 'voice', ?, 'delivered', ?, ?, ?, ?, ?, ?, ?)
      `).run(
        `msg-${uuid()}`,
        conv.id,
        projectId,
        user.id,
        user.name,
        content,
        fileId,
        durationSeconds,
        mimeType,
        waveform,
        label,
        isSimulation,
        now,
      );

      db.prepare(`
        UPDATE conversations
        SET last_message_preview = ?, last_updated_at = ?, unread_owner_count = unread_owner_count + 1
        WHERE id = ?
      `).run(content, now, conv.id);
    })();

    await businessAnalystService.respondToClientMessage(
      projectId,
      `[Client sent a ${durationSeconds}-second voice message regarding this project]`,
    );

    recordAuditEvent({
      actorUserId: user.id,
      actorRole: user.role,
      action: 'voice.message_uploaded',
      resourceType: 'conversation',
      resourceId: conv.id,
      projectId,
      metadata: { durationSeconds, hasFile: Boolean(fileId) },
      ipAddress: req.ip,
    });

    res.status(201).json({ conversation: hydrateConversation(projectId) });
  },
);

router.get('/voice-files/:fileId', (req, res) => {
  const safeName = path.basename(req.params.fileId);
  const db = getDb();
  const msg = db
    .prepare(
      `
      SELECT m.voice_mime_type, p.client_id
      FROM messages m
      JOIN projects p ON p.id = m.project_id
      WHERE m.voice_file_id = ?
    `,
    )
    .get(safeName) as
    | { voice_mime_type: string | null; client_id: string }
    | undefined;

  if (!msg) {
    res.status(404).json({ error: 'Voice recording not found' });
    return;
  }

  if (
    req.authUser!.role === 'client' &&
    msg.client_id !== req.authUser!.clientId
  ) {
    res.status(403).json({ error: 'Access denied to this voice recording' });
    return;
  }

  const fullPath = path.join(env.storageRoot, 'uploads', 'audio', safeName);
  if (!fs.existsSync(fullPath)) {
    res.status(404).json({ error: 'Audio file missing from storage' });
    return;
  }

  if (msg.voice_mime_type) {
    res.type(msg.voice_mime_type);
  }
  res.sendFile(fullPath);
});

router.post(
  '/:projectId/status',
  requireRole('owner'),
  (req, res) => {
    const status = z
      .enum(['active', 'awaiting_client', 'resolved'])
      .safeParse(req.body?.status);
    if (!status.success) {
      res.status(400).json({ error: 'Invalid status' });
      return;
    }
    const db = getDb();
    const projectId = String(req.params.projectId);
    db.prepare(
      'UPDATE conversations SET status = ? WHERE project_id = ?',
    ).run(status.data, projectId);
    res.json({ conversation: hydrateConversation(projectId) });
  },
);

export default router;
