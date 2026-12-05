import type { NextFunction, Request, Response } from 'express';
import { getDb } from '../../db/connection.js';
import { hashToken } from '../../utils/crypto.js';
import { recordAuditEvent } from '../audit/auditService.js';

export interface AuthenticatedUser {
  id: string;
  email: string;
  role: 'client' | 'owner';
  name: string;
  avatarInitials: string;
  clientId?: string;
  company?: string;
}

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthenticatedUser;
      sessionId?: string;
    }
  }
}

export const SESSION_COOKIE_NAME = 'vektor_session';

export function extractSessionToken(req: Request): string | null {
  const cookieToken = req.cookies?.[SESSION_COOKIE_NAME];
  if (typeof cookieToken === 'string' && cookieToken.length > 0) {
    return cookieToken;
  }
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return null;
}

export function authenticateToken(token: string): {
  user: AuthenticatedUser;
  sessionId: string;
} | null {
  const db = getDb();
  const tokenHash = hashToken(token);
  const now = new Date().toISOString();

  const row = db
    .prepare(
      `
      SELECT s.id AS session_id, s.expires_at, u.id, u.email, u.role, u.name, u.avatar_initials,
             c.id AS client_id, c.company
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      LEFT JOIN clients c ON c.user_id = u.id
      WHERE s.token_hash = ? AND s.expires_at > ?
    `,
    )
    .get(tokenHash, now) as
    | {
        session_id: string;
        expires_at: string;
        id: string;
        email: string;
        role: 'client' | 'owner';
        name: string;
        avatar_initials: string;
        client_id: string | null;
        company: string | null;
      }
    | undefined;

  if (!row) return null;

  return {
    sessionId: row.session_id,
    user: {
      id: row.id,
      email: row.email,
      role: row.role,
      name: row.name,
      avatarInitials: row.avatar_initials,
      clientId: row.client_id ?? undefined,
      company: row.company ?? undefined,
    },
  };
}

export function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const token = extractSessionToken(req);
  if (!token) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  const verified = authenticateToken(token);
  if (!verified) {
    res.status(401).json({ error: 'Session expired or invalid' });
    return;
  }

  req.authUser = verified.user;
  req.sessionId = verified.sessionId;
  next();
}

export function requireRole(role: 'client' | 'owner') {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.authUser) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (req.authUser.role !== role) {
      recordAuditEvent({
        actorUserId: req.authUser.id,
        actorRole: req.authUser.role,
        action: 'auth.forbidden_role',
        resourceType: 'route',
        resourceId: req.originalUrl,
        ipAddress: req.ip,
      });
      res.status(403).json({ error: 'Insufficient permissions' });
      return;
    }
    next();
  };
}

export function requireProjectAccess(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const user = req.authUser;
  if (!user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  const projectId = String(req.params.projectId ?? '');
  if (!projectId) {
    res.status(400).json({ error: 'Project ID required' });
    return;
  }

  const db = getDb();
  const project = db
    .prepare('SELECT id, client_id FROM projects WHERE id = ?')
    .get(projectId) as { id: string; client_id: string } | undefined;

  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }

  if (user.role === 'client' && project.client_id !== user.clientId) {
    recordAuditEvent({
      actorUserId: user.id,
      actorRole: user.role,
      action: 'security.unauthorized_project_access',
      resourceType: 'project',
      resourceId: projectId,
      projectId,
      ipAddress: req.ip,
    });
    res.status(403).json({ error: 'Access denied to this project' });
    return;
  }

  next();
}
