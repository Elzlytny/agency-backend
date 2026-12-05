import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../../db/connection.js';
import { encryptSecret, maskApiKey } from '../../utils/crypto.js';
import { MODEL_CATALOG } from '../agents/workforceDefinitions.js';
import { recordAuditEvent } from '../audit/auditService.js';
import { requireAuth, requireRole } from '../auth/authMiddleware.js';
import { executionEngine } from '../engine/executionEngine.js';
import { orchestratorService } from '../orchestrator/orchestratorService.js';

const router = Router();
router.use(requireAuth, requireRole('owner'));

const updateAgentConfigSchema = z.object({
  provider: z.enum(['openai', 'gemini', 'mock']),
  modelId: z.string().trim().min(1).max(100),
  temperature: z.number().min(0).max(1.5),
  maxTokens: z.number().int().min(256).max(32000),
  toolsEnabled: z.boolean(),
  streamingEnabled: z.boolean().optional().default(true),
  systemPrompt: z.string().trim().min(10).max(8000).optional(),
  enabled: z.boolean().optional(),
});

const updateProviderSchema = z.object({
  apiKey: z.string().trim().optional(),
  enabled: z.boolean(),
  baseUrl: z.string().trim().max(300).optional(),
});

const assignAgentsSchema = z.object({
  agentIds: z.array(z.string().min(1)).min(1),
  reason: z.string().trim().max(300).optional(),
});

router.get('/overview', (_req, res) => {
  const db = getDb();

  const clientCount = (
    db.prepare('SELECT COUNT(*) AS cnt FROM clients').get() as { cnt: number }
  ).cnt;
  const projectCounts = db
    .prepare(
      `
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status IN ('onboarding', 'requirements_review', 'planning', 'in_progress', 'qa_review', 'awaiting_approval') THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed
      FROM projects
    `,
    )
    .get() as { total: number; active: number; completed: number };

  const taskCounts = db
    .prepare(
      `
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued,
        SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
      FROM tasks
    `,
    )
    .get() as {
    total: number;
    queued: number;
    running: number;
    completed: number;
    failed: number;
  };

  const usageTotals = db
    .prepare(
      `
      SELECT
        COALESCE(SUM(total_tokens), 0) AS totalTokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS totalCostUsd
      FROM usage_records
    `,
    )
    .get() as { totalTokens: number; totalCostUsd: number };

  const unreadInbox = (
    db
      .prepare(
        'SELECT COALESCE(SUM(unread_owner_count), 0) AS cnt FROM conversations',
      )
      .get() as { cnt: number }
  ).cnt;

  res.json({
    metrics: {
      clients: clientCount,
      projects: projectCounts,
      tasks: taskCounts,
      usage: usageTotals,
      unreadInbox,
      worker: executionEngine.getStatus(),
    },
  });
});

router.get('/clients', (_req, res) => {
  const db = getDb();
  const rows = db
    .prepare(
      `
      SELECT c.id, c.company, c.job_title, c.phone, c.created_at,
             u.id AS user_id, u.name, u.email, u.avatar_initials,
             (SELECT COUNT(*) FROM projects p WHERE p.client_id = c.id) AS project_count
      FROM clients c
      JOIN users u ON u.id = c.user_id
      ORDER BY c.created_at DESC
    `,
    )
    .all();
  res.json({ clients: rows });
});

router.get('/projects', (_req, res) => {
  const db = getDb();
  const rows = db
    .prepare(
      `
      SELECT p.*, c.company, u.name AS client_name, u.email AS client_email
      FROM projects p
      JOIN clients c ON c.id = p.client_id
      JOIN users u ON u.id = c.user_id
      ORDER BY p.last_activity_at DESC
    `,
    )
    .all() as Array<Record<string, unknown>>;

  const projects = rows.map((p) => {
    const assignments = db
      .prepare(
        `
        SELECT pa.agent_id, pa.reason, pa.assigned_at, a.name AS agent_name, a.slug
        FROM project_agent_assignments pa
        JOIN agents a ON a.id = pa.agent_id
        WHERE pa.project_id = ? AND pa.active = 1
      `,
      )
      .all(p.id as string);
    const taskStats = db
      .prepare(
        `
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
          SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
          SUM(CASE WHEN status IN ('queued', 'running') THEN 1 ELSE 0 END) AS active
        FROM tasks WHERE project_id = ?
      `,
      )
      .get(p.id as string);
    return {
      ...p,
      assignedAgents: assignments,
      taskStats,
    };
  });

  res.json({ projects });
});

router.post('/projects/:projectId/assign-agents', (req, res) => {
  const parsed = assignAgentsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Select at least one valid agent.' });
    return;
  }

  const db = getDb();
  const { projectId } = req.params;
  const now = new Date().toISOString();

  db.transaction(() => {
    db.prepare(
      'UPDATE project_agent_assignments SET active = 0 WHERE project_id = ?',
    ).run(projectId);
    const upsert = db.prepare(`
      INSERT INTO project_agent_assignments (id, project_id, agent_id, reason, assigned_at, active)
      VALUES (?, ?, ?, ?, ?, 1)
      ON CONFLICT(project_id, agent_id) DO UPDATE SET active = 1, reason = excluded.reason, assigned_at = excluded.assigned_at
    `);
    for (const agentId of parsed.data.agentIds) {
      upsert.run(
        `asgn-${Date.now()}-${agentId}`,
        projectId,
        agentId,
        parsed.data.reason ?? 'Assigned by agency owner',
        now,
      );
    }
  })();

  recordAuditEvent({
    actorUserId: req.authUser!.id,
    actorRole: 'owner',
    action: 'owner.agents_assigned',
    resourceType: 'project',
    resourceId: projectId,
    projectId,
    metadata: { agentIds: parsed.data.agentIds },
    ipAddress: req.ip,
  });

  res.json({ ok: true });
});

router.post('/projects/:projectId/reorchestrate', (req, res) => {
  const selections = orchestratorService.selectAgentsForProject(
    req.params.projectId,
  );
  res.json({ selections });
});

router.get('/agents', (_req, res) => {
  const db = getDb();
  const agents = db
    .prepare(
      `
      SELECT a.*, c.provider, c.model_id, c.temperature, c.max_tokens, c.streaming_enabled, c.tools_enabled,
             (SELECT COUNT(*) FROM project_agent_assignments pa WHERE pa.agent_id = a.id AND pa.active = 1) AS active_projects_count,
             (SELECT COUNT(*) FROM execution_runs er WHERE er.agent_id = a.id) AS total_runs
      FROM agents a
      JOIN agent_configs c ON c.agent_id = a.id
      ORDER BY a.created_at ASC
    `,
    )
    .all() as Array<Record<string, unknown>>;

  res.json({
    agents: agents.map((a) => ({
      ...a,
      allowedTools: JSON.parse(a.allowed_tools_json as string),
      isPermanent: Boolean(a.is_permanent),
      enabled: Boolean(a.enabled),
      toolsEnabled: Boolean(a.tools_enabled),
      streamingEnabled: Boolean(a.streaming_enabled),
    })),
    modelCatalog: MODEL_CATALOG,
  });
});

router.patch('/agents/:agentId/config', (req, res) => {
  const parsed = updateAgentConfigSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Invalid agent configuration.',
      issues: parsed.error.flatten().fieldErrors,
    });
    return;
  }

  const db = getDb();
  const { agentId } = req.params;
  const existing = db
    .prepare('SELECT id FROM agents WHERE id = ?')
    .get(agentId);
  if (!existing) {
    res.status(404).json({ error: 'Agent not found' });
    return;
  }

  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare(`
      UPDATE agent_configs
      SET provider = ?, model_id = ?, temperature = ?, max_tokens = ?,
          streaming_enabled = ?, tools_enabled = ?, updated_at = ?
      WHERE agent_id = ?
    `).run(
      parsed.data.provider,
      parsed.data.modelId,
      parsed.data.temperature,
      parsed.data.maxTokens,
      parsed.data.streamingEnabled ? 1 : 0,
      parsed.data.toolsEnabled ? 1 : 0,
      now,
      agentId,
    );

    if (parsed.data.systemPrompt !== undefined) {
      db.prepare('UPDATE agents SET system_prompt = ? WHERE id = ?').run(
        parsed.data.systemPrompt,
        agentId,
      );
    }
    if (parsed.data.enabled !== undefined) {
      db.prepare('UPDATE agents SET enabled = ? WHERE id = ?').run(
        parsed.data.enabled ? 1 : 0,
        agentId,
      );
    }
  })();

  recordAuditEvent({
    actorUserId: req.authUser!.id,
    actorRole: 'owner',
    action: 'agent.config_updated',
    resourceType: 'agent',
    resourceId: agentId,
    metadata: {
      provider: parsed.data.provider,
      modelId: parsed.data.modelId,
    },
    ipAddress: req.ip,
  });

  res.json({ ok: true });
});

router.get('/providers', (_req, res) => {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM provider_configs ORDER BY provider ASC')
    .all() as Array<Record<string, unknown>>;

  res.json({
    providers: rows.map((r) => ({
      id: r.id,
      provider: r.provider,
      displayName: r.display_name,
      hasApiKey: Boolean(r.encrypted_api_key),
      keyHint: r.key_hint,
      baseUrl: r.base_url,
      enabled: Boolean(r.enabled),
      models: JSON.parse(r.available_models_json as string),
      updatedAt: r.updated_at,
    })),
  });
});

router.put('/providers/:provider', (req, res) => {
  const provider = req.params.provider;
  if (!['openai', 'gemini', 'mock'].includes(provider)) {
    res.status(400).json({ error: 'Unsupported provider' });
    return;
  }

  const parsed = updateProviderSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid provider configuration' });
    return;
  }

  const db = getDb();
  const now = new Date().toISOString();

  if (parsed.data.apiKey && parsed.data.apiKey.length > 0) {
    db.prepare(`
      UPDATE provider_configs
      SET encrypted_api_key = ?, key_hint = ?, enabled = ?, updated_at = ?
      WHERE provider = ?
    `).run(
      encryptSecret(parsed.data.apiKey),
      maskApiKey(parsed.data.apiKey),
      parsed.data.enabled ? 1 : 0,
      now,
      provider,
    );
  } else {
    db.prepare(`
      UPDATE provider_configs
      SET enabled = ?, updated_at = ?
      WHERE provider = ?
    `).run(parsed.data.enabled ? 1 : 0, now, provider);
  }

  if (parsed.data.baseUrl !== undefined) {
    db.prepare('UPDATE provider_configs SET base_url = ? WHERE provider = ?').run(
      parsed.data.baseUrl,
      provider,
    );
  }

  recordAuditEvent({
    actorUserId: req.authUser!.id,
    actorRole: 'owner',
    action: 'provider.config_updated',
    resourceType: 'provider',
    resourceId: provider,
    metadata: {
      enabled: parsed.data.enabled,
      keyUpdated: Boolean(parsed.data.apiKey),
    },
    ipAddress: req.ip,
  });

  res.json({ ok: true });
});

router.get('/tasks', (req, res) => {
  const db = getDb();
  const statusFilter =
    typeof req.query.status === 'string' ? req.query.status : '';
  const projectFilter =
    typeof req.query.projectId === 'string' ? req.query.projectId : '';

  const tasks = db
    .prepare(
      `
      SELECT t.*, p.name AS project_name, p.code AS project_code, a.name AS agent_name
      FROM tasks t
      JOIN projects p ON p.id = t.project_id
      JOIN agents a ON a.id = t.assigned_agent_id
      WHERE (? = '' OR t.status = ?)
        AND (? = '' OR t.project_id = ?)
      ORDER BY t.updated_at DESC
      LIMIT 150
    `,
    )
    .all(statusFilter, statusFilter, projectFilter, projectFilter);

  res.json({ tasks });
});

router.get('/runs', (req, res) => {
  const db = getDb();
  const projectFilter =
    typeof req.query.projectId === 'string' ? req.query.projectId : '';

  const runs = db
    .prepare(
      `
      SELECT er.*, t.title AS task_title, p.name AS project_name, a.name AS agent_name
      FROM execution_runs er
      JOIN tasks t ON t.id = er.task_id
      JOIN projects p ON p.id = er.project_id
      JOIN agents a ON a.id = er.agent_id
      WHERE (? = '' OR er.project_id = ?)
      ORDER BY er.started_at DESC
      LIMIT 100
    `,
    )
    .all(projectFilter, projectFilter) as Array<Record<string, unknown>>;

  res.json({
    runs: runs.map((r) => ({
      ...r,
      toolCalls: JSON.parse((r.tool_calls_json as string) || '[]'),
      outputPayload: r.output_payload_json
        ? JSON.parse(r.output_payload_json as string)
        : null,
    })),
  });
});

router.post('/tasks/:taskId/retry', (req, res) => {
  const db = getDb();
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `
      UPDATE tasks
      SET status = 'queued', error_message = NULL, locked_by = NULL, locked_at = NULL, updated_at = ?
      WHERE id = ? AND status IN ('failed', 'cancelled')
    `,
    )
    .run(now, req.params.taskId);

  if (result.changes === 0) {
    res.status(400).json({ error: 'Only failed or cancelled tasks can be retried.' });
    return;
  }

  recordAuditEvent({
    actorUserId: req.authUser!.id,
    actorRole: 'owner',
    action: 'task.retried',
    resourceType: 'task',
    resourceId: req.params.taskId,
    ipAddress: req.ip,
  });

  res.json({ ok: true });
});

router.post('/tasks/:taskId/cancel', (req, res) => {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    `
    UPDATE tasks
    SET status = 'cancelled', locked_by = NULL, locked_at = NULL, updated_at = ?
    WHERE id = ? AND status IN ('pending', 'queued', 'running')
  `,
  ).run(now, req.params.taskId);

  recordAuditEvent({
    actorUserId: req.authUser!.id,
    actorRole: 'owner',
    action: 'task.cancelled',
    resourceType: 'task',
    resourceId: req.params.taskId,
    ipAddress: req.ip,
  });

  res.json({ ok: true });
});

router.post('/engine/tick', async (_req, res) => {
  const processed = await executionEngine.processNextTask();
  res.json({ processed, worker: executionEngine.getStatus() });
});

router.get('/usage', (_req, res) => {
  const db = getDb();
  const byAgent = db
    .prepare(
      `
      SELECT a.id AS agentId, a.name AS agentName, u.provider, u.model,
             SUM(u.prompt_tokens) AS promptTokens,
             SUM(u.completion_tokens) AS completionTokens,
             SUM(u.total_tokens) AS totalTokens,
             SUM(u.estimated_cost_usd) AS estimatedCostUsd,
             COUNT(*) AS calls
      FROM usage_records u
      LEFT JOIN agents a ON a.id = u.agent_id
      GROUP BY a.id, u.provider, u.model
      ORDER BY totalTokens DESC
    `,
    )
    .all();

  const recent = db
    .prepare(
      `
      SELECT u.*, a.name AS agent_name, p.name AS project_name
      FROM usage_records u
      LEFT JOIN agents a ON a.id = u.agent_id
      LEFT JOIN projects p ON p.id = u.project_id
      ORDER BY u.created_at DESC
      LIMIT 50
    `,
    )
    .all();

  res.json({ byAgent, recent });
});

router.get('/audit-logs', (_req, res) => {
  const db = getDb();
  const logs = db
    .prepare(
      `
      SELECT ae.*, u.name AS actor_name, u.email AS actor_email
      FROM audit_events ae
      LEFT JOIN users u ON u.id = ae.actor_user_id
      ORDER BY ae.created_at DESC
      LIMIT 120
    `,
    )
    .all();
  res.json({ logs });
});

router.get('/settings', (_req, res) => {
  const db = getDb();
  const rows = db.prepare('SELECT key, value_json FROM system_settings').all() as Array<{
    key: string;
    value_json: string;
  }>;
  const settings: Record<string, unknown> = {};
  for (const r of rows) {
    settings[r.key] = JSON.parse(r.value_json);
  }
  res.json({ settings });
});

router.put('/settings', (req, res) => {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    `
    INSERT INTO system_settings (key, value_json, updated_at)
    VALUES ('agency_profile', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
  `,
  ).run(JSON.stringify(req.body ?? {}), now);

  recordAuditEvent({
    actorUserId: req.authUser!.id,
    actorRole: 'owner',
    action: 'system.settings_updated',
    resourceType: 'settings',
    resourceId: 'agency_profile',
    ipAddress: req.ip,
  });

  res.json({ ok: true });
});

export default router;
