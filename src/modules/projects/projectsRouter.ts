import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { v4 as uuid } from 'uuid';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { getDb } from '../../db/connection.js';
import { businessAnalystService } from '../agents/businessAnalystService.js';
import { recordAuditEvent } from '../audit/auditService.js';
import {
  requireAuth,
  requireProjectAccess,
} from '../auth/authMiddleware.js';
import { notifyOwners } from '../notifications/notificationService.js';
import { orchestratorService } from '../orchestrator/orchestratorService.js';
import { projectManagerService } from '../planning/projectManagerService.js';

const router = Router();

const createProjectSchema = z.object({
  name: z.string().trim().min(3).max(120),
  idea: z.string().trim().min(10).max(4000),
  targetDate: z.string().trim().optional(),
});

const approvalDecisionSchema = z.object({
  decision: z.enum(['Approved', 'Changes Requested']),
  feedbackNote: z.string().trim().max(2000).optional(),
});

const createRevisionSchema = z.object({
  type: z
    .enum([
      'Bug Report',
      'Change Request',
      'Minor Revision',
      'New Feature',
      'General Question',
    ])
    .default('Change Request'),
  title: z.string().trim().min(4).max(160),
  description: z.string().trim().min(10).max(3000),
  priority: z.enum(['Critical', 'High', 'Medium', 'Low']).default('Medium'),
  affectedArea: z.string().trim().max(120).optional().default('General'),
});

function mapStatusToClientLabel(
  status: string,
): 'In Progress' | 'Awaiting Approval' | 'Completed' | 'On Hold' {
  switch (status) {
    case 'completed':
      return 'Completed';
    case 'on_hold':
      return 'On Hold';
    case 'requirements_review':
    case 'awaiting_approval':
    case 'qa_review':
      return 'Awaiting Approval';
    default:
      return 'In Progress';
  }
}

function mapApprovalToClient(
  status: string,
): 'Approved' | 'Pending Review' | 'Changes Requested' {
  switch (status) {
    case 'approved':
      return 'Approved';
    case 'changes_requested':
      return 'Changes Requested';
    default:
      return 'Pending Review';
  }
}

function mapRevisionStatusToClient(
  status: string,
): 'Submitted' | 'Under Review' | 'Scheduled' | 'Resolved' {
  switch (status) {
    case 'under_review':
      return 'Under Review';
    case 'scheduled':
      return 'Scheduled';
    case 'resolved':
      return 'Resolved';
    default:
      return 'Submitted';
  }
}

export function hydrateProjectForClient(projectId: string) {
  const db = getDb();
  const p = db
    .prepare('SELECT * FROM projects WHERE id = ?')
    .get(projectId) as Record<string, unknown> | undefined;
  if (!p) return null;

  const sprint = db
    .prepare(
      `SELECT * FROM sprints WHERE project_id = ? ORDER BY created_at DESC LIMIT 1`,
    )
    .get(projectId) as Record<string, unknown> | undefined;

  const milestones = db
    .prepare(
      `SELECT * FROM milestones WHERE project_id = ? ORDER BY sort_order ASC, target_date ASC`,
    )
    .all(projectId) as Array<Record<string, unknown>>;

  const requirements = db
    .prepare(
      `SELECT * FROM requirements WHERE project_id = ? ORDER BY created_at ASC`,
    )
    .all(projectId) as Array<Record<string, unknown>>;

  const tasks = db
    .prepare(
      `SELECT id, title, milestone_id, status, due_date FROM tasks WHERE project_id = ? ORDER BY created_at ASC`,
    )
    .all(projectId) as Array<Record<string, unknown>>;

  const deliverables = db
    .prepare(
      `SELECT * FROM deliverables WHERE project_id = ? ORDER BY submitted_at DESC`,
    )
    .all(projectId) as Array<Record<string, unknown>>;

  const revisions = db
    .prepare(
      `SELECT * FROM revisions WHERE project_id = ? ORDER BY submitted_at DESC`,
    )
    .all(projectId) as Array<Record<string, unknown>>;

  const updates = db
    .prepare(
      `SELECT * FROM project_updates WHERE project_id = ? AND visible_to_client = 1 ORDER BY created_at DESC`,
    )
    .all(projectId) as Array<Record<string, unknown>>;

  const completedTasks = tasks.filter((t) => t.status === 'completed').length;

  return {
    id: p.id as string,
    code: p.code as string,
    name: p.name as string,
    shortDescription: p.short_description as string,
    fullSummary: p.full_summary as string,
    status: mapStatusToClientLabel(p.status as string),
    rawStatus: p.status as string,
    progress: Number(p.progress ?? 0),
    currentPhase: p.current_phase as string,
    timelineLabel: p.timeline_label as string,
    startDate: p.start_date as string,
    targetCompletionDate: p.target_completion_date as string,
    lastActivityAt: p.last_activity_at as string,
    nextMilestone: p.next_milestone as string,
    nextMilestoneDate: p.next_milestone_date as string,
    nextClientAction: p.next_client_action as string,
    activeSprint: sprint
      ? {
          name: sprint.name as string,
          goal: sprint.goal as string,
          startDate: sprint.start_date as string,
          endDate: sprint.end_date as string,
          progress: Number(sprint.progress ?? 0),
          completedItems: completedTasks,
          totalItems: Math.max(1, tasks.length),
        }
      : {
          name: 'Getting Started',
          goal: 'Preparing your initial project plan for review.',
          startDate: p.start_date as string,
          endDate: p.target_completion_date as string,
          progress: 0,
          completedItems: 0,
          totalItems: 1,
        },
    requirements: requirements.map((r) => ({
      id: r.id as string,
      code: r.code as string,
      title: r.title as string,
      description: r.description as string,
      category: r.category as string,
      priority: r.priority as string,
      status: mapApprovalToClient(r.status as string),
      updatedAt: r.updated_at as string,
      feedbackNote: (r.feedback_note as string | null) ?? undefined,
    })),
    milestones: milestones.map((m) => ({
      id: m.id as string,
      title: m.title as string,
      targetDate: m.target_date as string,
      status:
        m.status === 'completed'
          ? 'Completed'
          : m.status === 'in_progress'
            ? 'In Progress'
            : 'Upcoming',
      completionPercent: Number(m.completion_percent ?? 0),
      summary: m.summary as string,
    })),
    tasks: tasks.map((t) => ({
      id: t.id as string,
      title: t.title as string,
      milestoneId: (t.milestone_id as string | null) ?? '',
      status:
        t.status === 'completed'
          ? 'Completed'
          : t.status === 'running'
            ? 'In Progress'
            : 'Pending',
      dueDate: t.due_date as string,
    })),
    deliverables: deliverables.map((d) => ({
      id: d.id as string,
      name: d.name as string,
      fileName: d.file_name as string,
      type: d.type as string,
      version: d.version as string,
      submittedAt: d.submitted_at as string,
      fileSize: d.file_size_label as string,
      status: mapApprovalToClient(d.status as string),
      summary: d.summary as string,
      feedbackNote: (d.feedback_note as string | null) ?? undefined,
    })),
    requests: revisions.map((rv) => ({
      id: rv.id as string,
      type: rv.type as string,
      title: rv.title as string,
      description: rv.description as string,
      priority: rv.priority as string,
      affectedArea: rv.affected_area as string,
      status: mapRevisionStatusToClient(rv.status as string),
      submittedAt: rv.submitted_at as string,
      agencyNote: (rv.agency_note as string | null) ?? undefined,
    })),
    updates: updates.map((u) => ({
      id: u.id as string,
      title: u.title as string,
      summary: u.summary as string,
      timestamp: u.created_at as string,
      category: u.category as string,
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
          .prepare('SELECT id FROM projects ORDER BY last_activity_at DESC')
          .all() as Array<{ id: string }>)
      : (db
          .prepare(
            'SELECT id FROM projects WHERE client_id = ? ORDER BY last_activity_at DESC',
          )
          .all(user.clientId ?? '') as Array<{ id: string }>);

  const projects = rows
    .map((r) => hydrateProjectForClient(r.id))
    .filter(Boolean);
  res.json({ projects });
});

router.post('/', async (req, res) => {
  const user = req.authUser!;
  if (user.role !== 'client' || !user.clientId) {
    res.status(403).json({ error: 'Only client accounts can initiate new projects here.' });
    return;
  }

  const parsed = createProjectSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Please provide a project name and describe your idea.',
      issues: parsed.error.flatten().fieldErrors,
    });
    return;
  }

  const db = getDb();
  const projectId = `proj-${uuid().slice(0, 8)}`;
  const code = `PRJ-${Math.floor(100 + Math.random() * 899)}`;
  const now = new Date().toISOString();
  const startDate = now.slice(0, 10);
  const targetDate =
    parsed.data.targetDate ||
    new Date(Date.now() + 28 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const workspacePath = path.join(env.storageRoot, 'workspaces', projectId);

  fs.mkdirSync(workspacePath, { recursive: true });
  fs.writeFileSync(
    path.join(workspacePath, 'IDEA_BRIEF.md'),
    `# ${parsed.data.name}\n\n${parsed.data.idea}\n`,
    'utf8',
  );

  const shortDesc =
    parsed.data.idea.length > 120
      ? `${parsed.data.idea.slice(0, 117)}…`
      : parsed.data.idea;

  db.transaction(() => {
    db.prepare(`
      INSERT INTO projects (
        id, client_id, code, name, short_description, full_summary, status, progress,
        current_phase, timeline_label, start_date, target_completion_date,
        next_milestone, next_milestone_date, next_client_action, workspace_path,
        last_activity_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'onboarding', 5, 'Understanding Your Idea', ?, ?, ?, 'Plan Review & Approval', ?, 'Tell your Business Analyst more about your idea or review the proposed plan.', ?, ?, ?, ?)
    `).run(
      projectId,
      user.clientId,
      code,
      parsed.data.name,
      shortDesc,
      parsed.data.idea,
      `${startDate} – ${targetDate}`,
      startDate,
      targetDate,
      targetDate,
      workspacePath,
      now,
      now,
      now,
    );

    const convId = `conv-${uuid()}`;
    db.prepare(`
      INSERT INTO conversations (id, project_id, status, unread_client_count, unread_owner_count, last_message_preview, last_updated_at)
      VALUES (?, ?, 'active', 0, 1, ?, ?)
    `).run(convId, projectId, parsed.data.idea, now);

    db.prepare(`
      INSERT INTO messages (
        id, conversation_id, project_id, sender_type, sender_user_id, sender_name,
        kind, content, status, created_at
      ) VALUES (?, ?, ?, 'client', ?, ?, 'text', ?, 'read', ?)
    `).run(`msg-${uuid()}`, convId, projectId, user.id, user.name, parsed.data.idea, now);

    db.prepare(`
      INSERT INTO project_updates (id, project_id, title, summary, category, visible_to_client, created_at)
      VALUES (?, ?, 'Project created', 'We received your project idea and your Business Analyst is reviewing it.', 'Milestone', 1, ?)
    `).run(`upd-${uuid()}`, projectId, now);
  })();

  await businessAnalystService.respondToClientMessage(
    projectId,
    parsed.data.idea,
  );

  notifyOwners({
    projectId,
    title: `New client project: ${parsed.data.name}`,
    description: `${user.name} (${user.company ?? 'Client'}) submitted a new software idea.`,
    targetRoute: `/projects/${projectId}`,
    severity: 'info',
  });

  recordAuditEvent({
    actorUserId: user.id,
    actorRole: user.role,
    action: 'project.created',
    resourceType: 'project',
    resourceId: projectId,
    projectId,
    ipAddress: req.ip,
  });

  res.status(201).json({ project: hydrateProjectForClient(projectId) });
});

router.get('/:projectId', requireProjectAccess, (req, res) => {
  const project = hydrateProjectForClient(String(req.params.projectId));
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }
  res.json({ project });
});

router.post(
  '/:projectId/requirements/:reqId/decision',
  requireProjectAccess,
  (req, res) => {
    const parsed = approvalDecisionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Valid decision is required.' });
      return;
    }

    const projectId = String(req.params.projectId);
    const reqId = String(req.params.reqId);
    const db = getDb();
    const existing = db
      .prepare('SELECT id, title FROM requirements WHERE id = ? AND project_id = ?')
      .get(reqId, projectId) as { id: string; title: string } | undefined;

    if (!existing) {
      res.status(404).json({ error: 'Requirement not found' });
      return;
    }

    const now = new Date().toISOString();
    const dbStatus =
      parsed.data.decision === 'Approved' ? 'approved' : 'changes_requested';

    if (
      dbStatus === 'changes_requested' &&
      (!parsed.data.feedbackNote || parsed.data.feedbackNote.length < 4)
    ) {
      res.status(400).json({
        error: 'Please provide brief feedback when requesting changes.',
      });
      return;
    }

    db.transaction(() => {
      db.prepare(`
        UPDATE requirements
        SET status = ?, feedback_note = ?, updated_at = ?
        WHERE id = ?
      `).run(dbStatus, parsed.data.feedbackNote ?? null, now, reqId);

      db.prepare(`
        UPDATE approvals
        SET status = ?, decided_by_user_id = ?, feedback_note = ?, decided_at = ?
        WHERE project_id = ? AND target_type = 'requirement' AND target_id = ?
      `).run(
        dbStatus,
        req.authUser!.id,
        parsed.data.feedbackNote ?? null,
        now,
        projectId,
        reqId,
      );

      db.prepare(
        `UPDATE projects SET last_activity_at = ?, updated_at = ? WHERE id = ?`,
      ).run(now, now, projectId);
    })();

    // Check if ALL requirements are now approved -> trigger Planning & Orchestration!
    const unapprovedCount = (
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM requirements WHERE project_id = ? AND status != 'approved'`,
        )
        .get(projectId) as { cnt: number }
    ).cnt;

    const projectRow = db
      .prepare('SELECT status FROM projects WHERE id = ?')
      .get(projectId) as { status: string };

    if (
      unapprovedCount === 0 &&
      (projectRow.status === 'requirements_review' ||
        projectRow.status === 'onboarding')
    ) {
      const selections = orchestratorService.selectAgentsForProject(projectId);
      projectManagerService.createExecutionPlan(projectId, selections);
    }

    recordAuditEvent({
      actorUserId: req.authUser!.id,
      actorRole: req.authUser!.role,
      action: `requirement.${dbStatus}`,
      resourceType: 'requirement',
      resourceId: reqId,
      projectId,
      ipAddress: req.ip,
    });

    res.json({ project: hydrateProjectForClient(projectId) });
  },
);

router.post(
  '/:projectId/deliverables/:delId/decision',
  requireProjectAccess,
  (req, res) => {
    const parsed = approvalDecisionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Valid decision is required.' });
      return;
    }

    const projectId = String(req.params.projectId);
    const delId = String(req.params.delId);
    const db = getDb();
    const existing = db
      .prepare('SELECT id, name FROM deliverables WHERE id = ? AND project_id = ?')
      .get(delId, projectId) as { id: string; name: string } | undefined;

    if (!existing) {
      res.status(404).json({ error: 'Deliverable not found' });
      return;
    }

    const now = new Date().toISOString();
    const dbStatus =
      parsed.data.decision === 'Approved' ? 'approved' : 'changes_requested';

    if (
      dbStatus === 'changes_requested' &&
      (!parsed.data.feedbackNote || parsed.data.feedbackNote.length < 4)
    ) {
      res.status(400).json({
        error: 'Please provide brief feedback when requesting changes.',
      });
      return;
    }

    db.transaction(() => {
      db.prepare(`
        UPDATE deliverables
        SET status = ?, feedback_note = ?
        WHERE id = ?
      `).run(dbStatus, parsed.data.feedbackNote ?? null, delId);

      db.prepare(`
        UPDATE approvals
        SET status = ?, decided_by_user_id = ?, feedback_note = ?, decided_at = ?
        WHERE project_id = ? AND target_type = 'deliverable' AND target_id = ?
      `).run(
        dbStatus,
        req.authUser!.id,
        parsed.data.feedbackNote ?? null,
        now,
        projectId,
        delId,
      );

      if (dbStatus === 'changes_requested') {
        const revId = `reqst-${uuid()}`;
        db.prepare(`
          INSERT INTO revisions (
            id, project_id, type, title, description, priority, affected_area,
            status, agency_note, submitted_at, updated_at
          ) VALUES (?, ?, 'Minor Revision', ?, ?, 'High', 'Deliverable Review', 'submitted', 'Logged from deliverable feedback.', ?, ?)
        `).run(
          revId,
          projectId,
          `Revision for ${existing.name}`,
          parsed.data.feedbackNote!,
          now,
          now,
        );

        orchestratorService.assignTargetedRevisionTasks(
          projectId,
          revId,
          'Minor Revision',
          `Revision for ${existing.name}`,
          parsed.data.feedbackNote!,
          'High',
        );
      } else {
        const pendingDeliv = (
          db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM deliverables WHERE project_id = ? AND status != 'approved'`,
            )
            .get(projectId) as { cnt: number }
        ).cnt;

        const openTasks = (
          db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM tasks WHERE project_id = ? AND status IN ('pending', 'queued', 'running')`,
            )
            .get(projectId) as { cnt: number }
        ).cnt;

        if (pendingDeliv === 0 && openTasks === 0) {
          db.prepare(`
            UPDATE projects
            SET status = 'completed',
                progress = 100,
                current_phase = 'Completed & Approved',
                next_client_action = 'Everything is approved. No action needed.',
                last_activity_at = ?,
                updated_at = ?
            WHERE id = ?
          `).run(now, now, projectId);
        }
      }
    })();

    recordAuditEvent({
      actorUserId: req.authUser!.id,
      actorRole: req.authUser!.role,
      action: `deliverable.${dbStatus}`,
      resourceType: 'deliverable',
      resourceId: delId,
      projectId,
      ipAddress: req.ip,
    });

    res.json({ project: hydrateProjectForClient(projectId) });
  },
);

router.get(
  '/:projectId/deliverables/:delId/download',
  requireProjectAccess,
  (req, res) => {
    const projectId = String(req.params.projectId);
    const delId = String(req.params.delId);
    const db = getDb();
    const row = db
      .prepare(
        'SELECT file_name, file_path FROM deliverables WHERE id = ? AND project_id = ?',
      )
      .get(delId, projectId) as
      | { file_name: string; file_path: string }
      | undefined;

    if (!row || !fs.existsSync(row.file_path)) {
      res.status(404).json({ error: 'Deliverable file not found on storage.' });
      return;
    }

    res.download(row.file_path, row.file_name);
  },
);

router.post('/:projectId/revisions', requireProjectAccess, (req, res) => {
  const parsed = createRevisionSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Please describe your request clearly.',
      issues: parsed.error.flatten().fieldErrors,
    });
    return;
  }

  const projectId = String(req.params.projectId);
  const db = getDb();
  const revId = `reqst-${uuid()}`;
  const now = new Date().toISOString();
  const requiresScopeApproval =
    parsed.data.type === 'New Feature' && parsed.data.priority === 'Critical'
      ? 1
      : 0;

  db.prepare(`
    INSERT INTO revisions (
      id, project_id, type, title, description, priority, affected_area,
      status, impact_summary, requires_scope_approval, agency_note, submitted_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'under_review', ?, ?, ?, ?, ?)
  `).run(
    revId,
    projectId,
    parsed.data.type,
    parsed.data.title,
    parsed.data.description,
    parsed.data.priority,
    parsed.data.affectedArea,
    'Targeted update scoped without rebuilding existing features.',
    requiresScopeApproval,
    'Your feedback has been received. Our team has queued a targeted update.',
    now,
    now,
  );

  orchestratorService.assignTargetedRevisionTasks(
    projectId,
    revId,
    parsed.data.type,
    parsed.data.title,
    parsed.data.description,
    parsed.data.priority,
  );

  db.prepare(`
    INSERT INTO project_updates (id, project_id, title, summary, category, visible_to_client, created_at)
    VALUES (?, ?, ?, 'We received your request and scheduled a targeted update.', 'Update', 1, ?)
  `).run(`upd-${uuid()}`, projectId, `Request received: ${parsed.data.title}`, now);

  notifyOwners({
    projectId,
    title: `Client request: ${parsed.data.title}`,
    description: `${parsed.data.type} logged and queued for targeted execution.`,
    targetRoute: `/projects/${projectId}`,
    severity: 'info',
  });

  recordAuditEvent({
    actorUserId: req.authUser!.id,
    actorRole: req.authUser!.role,
    action: 'revision.submitted',
    resourceType: 'revision',
    resourceId: revId,
    projectId,
    ipAddress: req.ip,
  });

  res.status(201).json({ project: hydrateProjectForClient(projectId) });
});

export default router;
