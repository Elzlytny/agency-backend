import { v4 as uuid } from 'uuid';
import { getDb } from '../../db/connection.js';

export interface CreateNotificationInput {
  userId: string;
  projectId?: string | null;
  title: string;
  description: string;
  targetRoute: string;
  severity?: 'info' | 'action' | 'success' | 'alert';
}

export function createNotification(input: CreateNotificationInput): string {
  const db = getDb();
  const id = `notif-${uuid()}`;
  db.prepare(`
    INSERT INTO notifications (
      id, user_id, project_id, title, description, target_route, severity, read_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
  `).run(
    id,
    input.userId,
    input.projectId ?? null,
    input.title,
    input.description,
    input.targetRoute,
    input.severity ?? 'info',
    new Date().toISOString(),
  );
  return id;
}

export function notifyProjectClient(
  projectId: string,
  input: Omit<CreateNotificationInput, 'userId' | 'projectId'>,
): void {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT c.user_id AS userId FROM projects p JOIN clients c ON c.id = p.client_id WHERE p.id = ?`,
    )
    .get(projectId) as { userId: string } | undefined;
  if (!row) return;
  createNotification({
    userId: row.userId,
    projectId,
    ...input,
  });
}

export function notifyOwners(
  input: Omit<CreateNotificationInput, 'userId'>,
): void {
  const db = getDb();
  const owners = db
    .prepare(`SELECT id FROM users WHERE role = 'owner'`)
    .all() as Array<{ id: string }>;
  for (const owner of owners) {
    createNotification({
      userId: owner.id,
      ...input,
    });
  }
}
