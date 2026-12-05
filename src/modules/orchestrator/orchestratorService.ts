import { v4 as uuid } from 'uuid';
import { getDb } from '../../db/connection.js';
import { recordAuditEvent } from '../audit/auditService.js';

export interface SpecialistSelection {
  agentId: string;
  reason: string;
}

export const orchestratorService = {
  /**
   * Conditional agent selection based on project requirements/scope.
   * Never assigns every agent blindly unless scope warrants it.
   */
  selectAgentsForProject(projectId: string): SpecialistSelection[] {
    const db = getDb();
    const requirements = db
      .prepare('SELECT title, description, category FROM requirements WHERE project_id = ?')
      .all(projectId) as Array<{ title: string; description: string; category: string }>;

    const combinedText = requirements
      .map((r) => `${r.category} ${r.title} ${r.description}`)
      .join(' ')
      .toLowerCase();

    const selections: SpecialistSelection[] = [
      {
        agentId: 'agent-orchestrator',
        reason: 'Workforce coordination and dependency management',
      },
      {
        agentId: 'agent-business-analyst',
        reason: 'Client communication and expectation alignment',
      },
      {
        agentId: 'agent-project-manager',
        reason: 'Milestone, sprint, and task planning',
      },
      {
        agentId: 'agent-software-architect',
        reason: 'System architecture and module boundaries',
      },
    ];

    const needsUi =
      requirements.some((r) => r.category === 'UX / UI' || r.category === 'Core Feature') ||
      /screen|dashboard|portal|ui|design|mobile|page|form/.test(combinedText);
    if (needsUi) {
      selections.push({
        agentId: 'agent-ui-ux-designer',
        reason: 'Screen layouts and accessible user experience',
      });
      selections.push({
        agentId: 'agent-frontend-developer',
        reason: 'Client-facing interface implementation',
      });
    }

    const needsDb =
      requirements.some((r) => r.category === 'Security' || r.category === 'Core Feature') ||
      /database|store|save|record|history|ledger|account|vault|export/.test(combinedText);
    if (needsDb) {
      selections.push({
        agentId: 'agent-database-engineer',
        reason: 'Persistent data schema and indexing',
      });
    }

    selections.push({
      agentId: 'agent-backend-developer',
      reason: 'Core API logic, validation, and security enforcement',
    });
    selections.push({
      agentId: 'agent-qa-engineer',
      reason: 'Automated testing, security verification, and acceptance checks',
    });
    selections.push({
      agentId: 'agent-devops-engineer',
      reason: 'Build verification and deliverable packaging',
    });

    const now = new Date().toISOString();
    const upsert = db.prepare(`
      INSERT INTO project_agent_assignments (id, project_id, agent_id, reason, assigned_at, active)
      VALUES (?, ?, ?, ?, ?, 1)
      ON CONFLICT(project_id, agent_id) DO UPDATE SET reason = excluded.reason, active = 1
    `);

    db.transaction(() => {
      for (const sel of selections) {
        upsert.run(`asgn-${uuid()}`, projectId, sel.agentId, sel.reason, now);
      }
    })();

    recordAuditEvent({
      actorRole: 'agent',
      action: 'orchestrator.agents_assigned',
      resourceType: 'project',
      resourceId: projectId,
      projectId,
      metadata: { assignedAgentIds: selections.map((s) => s.agentId) },
    });

    return selections;
  },

  /**
   * Targeted assignment for revisions/bug fixes (does NOT rebuild whole project).
   */
  assignTargetedRevisionTasks(
    projectId: string,
    revisionId: string,
    revisionType: string,
    title: string,
    description: string,
    priority: string,
  ): { bugfixTaskId: string; qaRetestTaskId: string } {
    const db = getDb();
    const now = new Date().toISOString();
    const dueDate = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);

    const text = `${title} ${description}`.toLowerCase();
    const targetAgentId = /button|color|text|screen|layout|ui|page|mobile/.test(text)
      ? 'agent-frontend-developer'
      : /database|table|query|schema/.test(text)
        ? 'agent-database-engineer'
        : 'agent-backend-developer';

    db.prepare(`
      INSERT INTO project_agent_assignments (id, project_id, agent_id, reason, assigned_at, active)
      VALUES (?, ?, ?, ?, ?, 1)
      ON CONFLICT(project_id, agent_id) DO UPDATE SET active = 1
    `).run(
      `asgn-${uuid()}`,
      projectId,
      targetAgentId,
      `Targeted revision: ${title}`,
      now,
    );

    const fixTaskId = `tsk-${uuid()}`;
    const qaTaskId = `tsk-${uuid()}`;

    db.transaction(() => {
      db.prepare(`
        INSERT INTO tasks (
          id, project_id, assigned_agent_id, title, description, acceptance_criteria,
          task_type, priority, status, attempts, max_attempts, due_date, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, 3, ?, ?, ?)
      `).run(
        fixTaskId,
        projectId,
        targetAgentId,
        `Address request: ${title}`,
        description,
        'Targeted change implemented without breaking existing functionality.',
        revisionType === 'Bug Report' ? 'bugfix' : 'revision',
        priority,
        dueDate,
        now,
        now,
      );

      db.prepare(`
        INSERT INTO tasks (
          id, project_id, assigned_agent_id, title, description, acceptance_criteria,
          task_type, priority, status, attempts, max_attempts, due_date, created_at, updated_at
        ) VALUES (?, ?, 'agent-qa-engineer', ?, ?, ?, 'qa', ?, 'queued', 0, 3, ?, ?, ?)
      `).run(
        qaTaskId,
        projectId,
        `Verify fix: ${title}`,
        `Re-test updated behavior for revision ${revisionId} and ensure regression suite passes.`,
        'All tests pass after targeted adjustment.',
        priority,
        dueDate,
        now,
        now,
      );

      db.prepare(`
        INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)
      `).run(qaTaskId, fixTaskId);

      db.prepare(
        `UPDATE revisions SET status = 'scheduled', updated_at = ? WHERE id = ?`,
      ).run(now, revisionId);
    })();

    return { bugfixTaskId: fixTaskId, qaRetestTaskId: qaTaskId };
  },

  /**
   * When QA fails a task, route a targeted bugfix task + QA retest task.
   */
  handleQaFailure(
    projectId: string,
    failedQaTaskId: string,
    errorReason: string,
  ): { fixTaskId: string; retestTaskId: string } | null {
    const db = getDb();

    // Prevent infinite QA-fix loops (cap at 2 auto-remediation cycles per project)
    const existingAutoFixes = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM tasks WHERE project_id = ? AND task_type = 'bugfix' AND title LIKE 'Auto-fix QA failure%'`,
      )
      .get(projectId) as { cnt: number };

    if (existingAutoFixes.cnt >= 2) {
      return null;
    }

    const now = new Date().toISOString();
    const dueDate = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);

    const fixTaskId = `tsk-${uuid()}`;
    const retestTaskId = `tsk-${uuid()}`;

    db.transaction(() => {
      db.prepare(`
        INSERT INTO tasks (
          id, project_id, assigned_agent_id, title, description, acceptance_criteria,
          task_type, priority, status, attempts, max_attempts, due_date, created_at, updated_at
        ) VALUES (?, ?, 'agent-backend-developer', ?, ?, ?, 'bugfix', 'Critical', 'queued', 0, 3, ?, ?, ?)
      `).run(
        fixTaskId,
        projectId,
        `Auto-fix QA failure (${failedQaTaskId.slice(0, 8)})`,
        `Resolve QA failure: ${errorReason}`,
        'Failing checks pass on re-run.',
        dueDate,
        now,
        now,
      );

      db.prepare(`
        INSERT INTO tasks (
          id, project_id, assigned_agent_id, title, description, acceptance_criteria,
          task_type, priority, status, attempts, max_attempts, due_date, created_at, updated_at
        ) VALUES (?, ?, 'agent-qa-engineer', ?, ?, ?, 'qa', 'Critical', 'queued', 0, 3, ?, ?, ?)
      `).run(
        retestTaskId,
        projectId,
        'QA retest after fix',
        'Re-run workspace test suite and acceptance checks after bugfix.',
        'All functional and regression checks pass.',
        dueDate,
        now,
        now,
      );

      db.prepare(
        `INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)`,
      ).run(retestTaskId, fixTaskId);

      // Re-point any downstream DevOps packaging tasks depending on failed QA to depend on retestTaskId
      const downstream = db
        .prepare(
          `SELECT task_id FROM task_dependencies WHERE depends_on_task_id = ?`,
        )
        .all(failedQaTaskId) as Array<{ task_id: string }>;

      for (const row of downstream) {
        db.prepare(
          `DELETE FROM task_dependencies WHERE task_id = ? AND depends_on_task_id = ?`,
        ).run(row.task_id, failedQaTaskId);
        db.prepare(
          `INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)`,
        ).run(row.task_id, retestTaskId);
      }
    })();

    recordAuditEvent({
      actorRole: 'agent',
      action: 'orchestrator.qa_failure_routed',
      resourceType: 'task',
      resourceId: failedQaTaskId,
      projectId,
      metadata: { fixTaskId, retestTaskId, errorReason },
    });

    return { fixTaskId, retestTaskId };
  },
};
