import { v4 as uuid } from 'uuid';
import { getDb } from '../../db/connection.js';

export interface RecordAuditInput {
  actorUserId?: string | null;
  actorRole: 'client' | 'owner' | 'system' | 'agent';
  action: string;
  resourceType: string;
  resourceId: string;
  projectId?: string | null;
  metadata?: Record<string, unknown>;
  ipAddress?: string | null;
}

export function recordAuditEvent(input: RecordAuditInput): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO audit_events (
      id, actor_user_id, actor_role, action, resource_type, resource_id, project_id, metadata_json, ip_address, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    `aud-${uuid()}`,
    input.actorUserId ?? null,
    input.actorRole,
    input.action,
    input.resourceType,
    input.resourceId,
    input.projectId ?? null,
    JSON.stringify(input.metadata ?? {}),
    input.ipAddress ?? null,
    new Date().toISOString(),
  );
}
