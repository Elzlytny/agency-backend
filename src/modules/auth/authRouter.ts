import { Router, type Response } from 'express';
import { v4 as uuid } from 'uuid';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { getDb } from '../../db/connection.js';
import {
  generateRandomToken,
  hashPassword,
  hashToken,
  verifyPassword,
} from '../../utils/crypto.js';
import { recordAuditEvent } from '../audit/auditService.js';
import { createNotification } from '../notifications/notificationService.js';
import {
  authenticateToken,
  extractSessionToken,
  requireAuth,
  SESSION_COOKIE_NAME,
  type AuthenticatedUser,
} from './authMiddleware.js';

const router = Router();

const registerSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().email().max(160),
  password: z.string().min(8).max(128),
  company: z.string().trim().min(2).max(120),
  jobTitle: z.string().trim().max(80).optional(),
  rememberMe: z.boolean().optional().default(true),
});

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1),
  rememberMe: z.boolean().optional().default(true),
  expectedRole: z.enum(['client', 'owner']).optional(),
});

const forgotSchema = z.object({
  email: z.string().trim().email(),
});

const resetSchema = z.object({
  token: z.string().min(16),
  newPassword: z.string().min(8).max(128),
});

function createSessionAndCookie(
  res: Response,
  user: AuthenticatedUser,
  rememberMe: boolean,
  userAgent: string | undefined,
  ipAddress: string | undefined,
): { token: string; expiresAt: string } {
  const db = getDb();
  const rawToken = generateRandomToken(32);
  const ttlMs = rememberMe
    ? 14 * 24 * 60 * 60 * 1000
    : 12 * 60 * 60 * 1000;
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO sessions (id, user_id, token_hash, expires_at, user_agent, ip_address, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    `sess-${uuid()}`,
    user.id,
    hashToken(rawToken),
    expiresAt,
    userAgent ?? null,
    ipAddress ?? null,
    now,
  );

  res.cookie(SESSION_COOKIE_NAME, rawToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.nodeEnv === 'production',
    maxAge: rememberMe ? ttlMs : undefined,
    path: '/',
  });

  return { token: rawToken, expiresAt };
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'CL';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

router.post('/register', (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Please check your registration details.',
      issues: parsed.error.flatten().fieldErrors,
    });
    return;
  }

  const db = getDb();
  const email = parsed.data.email.toLowerCase();
  const existing = db
    .prepare('SELECT id FROM users WHERE email = ?')
    .get(email);
  if (existing) {
    res.status(409).json({ error: 'An account with this email already exists.' });
    return;
  }

  const userId = `user-${uuid()}`;
  const clientId = `client-${uuid()}`;
  const now = new Date().toISOString();
  const initials = getInitials(parsed.data.name);

  db.transaction(() => {
    db.prepare(`
      INSERT INTO users (id, email, password_hash, role, name, avatar_initials, created_at, updated_at)
      VALUES (?, ?, ?, 'client', ?, ?, ?, ?)
    `).run(
      userId,
      email,
      hashPassword(parsed.data.password),
      parsed.data.name,
      initials,
      now,
      now,
    );

    db.prepare(`
      INSERT INTO clients (id, user_id, company, job_title, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      clientId,
      userId,
      parsed.data.company,
      parsed.data.jobTitle ?? 'Founder / Product Lead',
      now,
    );
  })();

  createNotification({
    userId,
    title: 'Welcome to Vektor Software Agency',
    description:
      'Create your first project to share your idea with your Business Analyst.',
    targetRoute: '/projects',
    severity: 'success',
  });

  recordAuditEvent({
    actorUserId: userId,
    actorRole: 'client',
    action: 'auth.register',
    resourceType: 'user',
    resourceId: userId,
    ipAddress: req.ip,
  });

  const user: AuthenticatedUser = {
    id: userId,
    email,
    role: 'client',
    name: parsed.data.name,
    avatarInitials: initials,
    clientId,
    company: parsed.data.company,
  };

  const session = createSessionAndCookie(
    res,
    user,
    parsed.data.rememberMe,
    req.get('user-agent'),
    req.ip,
  );

  res.status(201).json({
    user,
    token: session.token,
    expiresAt: session.expiresAt,
  });
});

router.post('/login', (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Please enter a valid email and password.' });
    return;
  }

  const db = getDb();
  const email = parsed.data.email.toLowerCase();

  const row = db
    .prepare(
      `
      SELECT u.id, u.email, u.password_hash, u.role, u.name, u.avatar_initials,
             c.id AS client_id, c.company
      FROM users u
      LEFT JOIN clients c ON c.user_id = u.id
      WHERE u.email = ?
    `,
    )
    .get(email) as
    | {
        id: string;
        email: string;
        password_hash: string;
        role: 'client' | 'owner';
        name: string;
        avatar_initials: string;
        client_id: string | null;
        company: string | null;
      }
    | undefined;

  if (!row || !verifyPassword(parsed.data.password, row.password_hash)) {
    recordAuditEvent({
      actorRole: 'system',
      action: 'auth.login_failed',
      resourceType: 'user',
      resourceId: email,
      ipAddress: req.ip,
    });
    res.status(401).json({ error: 'Invalid email or password.' });
    return;
  }

  if (parsed.data.expectedRole && row.role !== parsed.data.expectedRole) {
    res.status(403).json({
      error:
        parsed.data.expectedRole === 'owner'
          ? 'Owner account required for the Agency Control Center.'
          : 'Please sign in with a client account.',
    });
    return;
  }

  const user: AuthenticatedUser = {
    id: row.id,
    email: row.email,
    role: row.role,
    name: row.name,
    avatarInitials: row.avatar_initials,
    clientId: row.client_id ?? undefined,
    company: row.company ?? undefined,
  };

  const session = createSessionAndCookie(
    res,
    user,
    parsed.data.rememberMe,
    req.get('user-agent'),
    req.ip,
  );

  recordAuditEvent({
    actorUserId: user.id,
    actorRole: user.role,
    action: 'auth.login',
    resourceType: 'user',
    resourceId: user.id,
    ipAddress: req.ip,
  });

  res.json({
    user,
    token: session.token,
    expiresAt: session.expiresAt,
  });
});

router.post('/logout', requireAuth, (req, res) => {
  const db = getDb();
  if (req.sessionId) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(req.sessionId);
  }
  res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
  recordAuditEvent({
    actorUserId: req.authUser?.id,
    actorRole: req.authUser?.role ?? 'system',
    action: 'auth.logout',
    resourceType: 'session',
    resourceId: req.sessionId ?? 'unknown',
    ipAddress: req.ip,
  });
  res.json({ ok: true });
});

router.get('/session', (req, res) => {
  const token = extractSessionToken(req);
  if (!token) {
    res.json({ user: null });
    return;
  }
  const verified = authenticateToken(token);
  res.json({ user: verified ? verified.user : null });
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.authUser });
});

router.post('/forgot-password', (req, res) => {
  const parsed = forgotSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Please enter a valid email address.' });
    return;
  }

  const db = getDb();
  const email = parsed.data.email.toLowerCase();
  const user = db
    .prepare('SELECT id, role FROM users WHERE email = ?')
    .get(email) as { id: string; role: 'client' | 'owner' } | undefined;

  let devResetToken: string | undefined;
  if (user) {
    const rawToken = generateRandomToken(24);
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    db.prepare(`
      INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      `rst-${uuid()}`,
      user.id,
      hashToken(rawToken),
      expiresAt,
      new Date().toISOString(),
    );
    if (env.nodeEnv !== 'production') {
      devResetToken = rawToken;
    }
    recordAuditEvent({
      actorUserId: user.id,
      actorRole: user.role,
      action: 'auth.password_reset_requested',
      resourceType: 'user',
      resourceId: user.id,
      ipAddress: req.ip,
    });
  }

  res.json({
    ok: true,
    message:
      'If an account exists for that email, password reset instructions have been issued.',
    ...(devResetToken ? { devResetToken } : {}),
  });
});

router.post('/reset-password', (req, res) => {
  const parsed = resetSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Valid reset token and new password (8+ chars) are required.',
    });
    return;
  }

  const db = getDb();
  const tokenHash = hashToken(parsed.data.token);
  const now = new Date().toISOString();

  const row = db
    .prepare(
      `
      SELECT id, user_id FROM password_reset_tokens
      WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
    `,
    )
    .get(tokenHash, now) as { id: string; user_id: string } | undefined;

  if (!row) {
    res.status(400).json({ error: 'Reset token is invalid or expired.' });
    return;
  }

  db.transaction(() => {
    db.prepare(
      'UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?',
    ).run(hashPassword(parsed.data.newPassword), now, row.user_id);
    db.prepare(
      'UPDATE password_reset_tokens SET used_at = ? WHERE id = ?',
    ).run(now, row.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.user_id);
  })();

  res.json({ ok: true });
});

export default router;
