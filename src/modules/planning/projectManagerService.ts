import { v4 as uuid } from 'uuid';
import { getDb } from '../../db/connection.js';
import { recordAuditEvent } from '../audit/auditService.js';
import { notifyProjectClient } from '../notifications/notificationService.js';
import type { SpecialistSelection } from '../orchestrator/orchestratorService.js';

export const projectManagerService = {
  /**
   * Creates the initial Sprint, Milestones, Dependency-ordered Tasks, and Client Update
   * after the client approves the project requirements.
   */
  createExecutionPlan(
    projectId: string,
    assignedAgents: SpecialistSelection[],
  ): { sprintId: string; taskIds: string[] } {
    const db = getDb();
    const existingTasks = db
      .prepare(`SELECT id FROM tasks WHERE project_id = ? LIMIT 1`)
      .get(projectId);
    if (existingTasks) {
      return { sprintId: '', taskIds: [] };
    }

    const now = new Date().toISOString();
    const startDate = now.slice(0, 10);
    const endDate = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);

    const sprintId = `sprint-${uuid()}`;
    const assignedSet = new Set(assignedAgents.map((a) => a.agentId));
    const createdTaskIds: string[] = [];

    db.transaction(() => {
      db.prepare(`
        INSERT INTO sprints (id, project_id, name, goal, start_date, end_date, status, progress, created_at)
        VALUES (?, ?, 'Current Focus — Build & Verify', 'Design, build, and verify the core features you approved.', ?, ?, 'active', 0, ?)
      `).run(sprintId, projectId, startDate, endDate, now);

      const msDesign = `ms-${uuid()}`;
      const msBuild = `ms-${uuid()}`;
      const msLaunch = `ms-${uuid()}`;

      db.prepare(`
        INSERT INTO milestones (id, project_id, sprint_id, title, summary, target_date, status, completion_percent, sort_order)
        VALUES (?, ?, ?, 'Design & Structure Plan', 'Preparing your visual layouts and software structure.', ?, 'in_progress', 0, 1)
      `).run(msDesign, projectId, sprintId, startDate);

      db.prepare(`
        INSERT INTO milestones (id, project_id, sprint_id, title, summary, target_date, status, completion_percent, sort_order)
        VALUES (?, ?, ?, 'Building Core Features', 'Creating your screens, features, and secure data storage.', ?, 'upcoming', 0, 2)
      `).run(
        msBuild,
        projectId,
        sprintId,
        new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
          .toISOString()
          .slice(0, 10),
      );

      db.prepare(`
        INSERT INTO milestones (id, project_id, sprint_id, title, summary, target_date, status, completion_percent, sort_order)
        VALUES (?, ?, ?, 'Quality Checks & Preview Ready', 'Testing everything and preparing files for your review.', ?, 'upcoming', 0, 3)
      `).run(msLaunch, projectId, sprintId, endDate);

      const insertTask = db.prepare(`
        INSERT INTO tasks (
          id, project_id, sprint_id, milestone_id, assigned_agent_id, title, description,
          acceptance_criteria, task_type, priority, status, attempts, max_attempts,
          due_date, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, 3, ?, ?, ?)
      `);
      const addDep = db.prepare(`
        INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)
      `);

      const archTaskId = `tsk-${uuid()}`;
      insertTask.run(
        archTaskId,
        projectId,
        sprintId,
        msDesign,
        'agent-software-architect',
        'Design system architecture & plan',
        'Create clean architecture blueprint in docs/ARCHITECTURE.md aligned with approved requirements.',
        'Architecture spec written and published.',
        'architecture',
        'High',
        startDate,
        now,
        now,
      );
      createdTaskIds.push(archTaskId);

      let uiTaskId: string | null = null;
      if (assignedSet.has('agent-ui-ux-designer')) {
        uiTaskId = `tsk-${uuid()}`;
        insertTask.run(
          uiTaskId,
          projectId,
          sprintId,
          msDesign,
          'agent-ui-ux-designer',
          'Create screen designs & layout spec',
          'Prepare accessible dark-tech screen layouts and flow specs in design/UI_SPEC.md.',
          'Design spec created.',
          'ui_ux',
          'High',
          startDate,
          now,
          now,
        );
        addDep.run(uiTaskId, archTaskId);
        createdTaskIds.push(uiTaskId);
      }

      let dbTaskId: string | null = null;
      if (assignedSet.has('agent-database-engineer')) {
        dbTaskId = `tsk-${uuid()}`;
        insertTask.run(
          dbTaskId,
          projectId,
          sprintId,
          msBuild,
          'agent-database-engineer',
          'Set up data tables & indexes',
          'Author normalized SQL schema and indexes in db/schema.sql.',
          'Schema file created.',
          'database',
          'High',
          endDate,
          now,
          now,
        );
        addDep.run(dbTaskId, archTaskId);
        createdTaskIds.push(dbTaskId);
      }

      const backendTaskId = `tsk-${uuid()}`;
      insertTask.run(
        backendTaskId,
        projectId,
        sprintId,
        msBuild,
        'agent-backend-developer',
        'Build core server logic & unit tests',
        'Implement backend module and automated tests inside project workspace.',
        'Unit tests execute and pass.',
        'backend',
        'High',
        endDate,
        now,
        now,
      );
      addDep.run(backendTaskId, archTaskId);
      if (dbTaskId) addDep.run(backendTaskId, dbTaskId);
      createdTaskIds.push(backendTaskId);

      let frontendTaskId: string | null = null;
      if (assignedSet.has('agent-frontend-developer')) {
        frontendTaskId = `tsk-${uuid()}`;
        insertTask.run(
          frontendTaskId,
          projectId,
          sprintId,
          msBuild,
          'agent-frontend-developer',
          'Build client screens & interface',
          'Implement frontend view module inside project workspace.',
          'Frontend files generated.',
          'frontend',
          'High',
          endDate,
          now,
          now,
        );
        if (uiTaskId) addDep.run(frontendTaskId, uiTaskId);
        addDep.run(frontendTaskId, backendTaskId);
        createdTaskIds.push(frontendTaskId);
      }

      const qaTaskId = `tsk-${uuid()}`;
      insertTask.run(
        qaTaskId,
        projectId,
        sprintId,
        msLaunch,
        'agent-qa-engineer',
        'Verify features, tests & security checks',
        'Execute workspace tests, check acceptance criteria, and publish Quality Check Summary.',
        'All tests pass with zero blockers.',
        'qa',
        'Critical',
        endDate,
        now,
        now,
      );
      addDep.run(qaTaskId, backendTaskId);
      if (frontendTaskId) addDep.run(qaTaskId, frontendTaskId);
      createdTaskIds.push(qaTaskId);

      const devopsTaskId = `tsk-${uuid()}`;
      insertTask.run(
        devopsTaskId,
        projectId,
        sprintId,
        msLaunch,
        'agent-devops-engineer',
        'Package preview & launch files',
        'Assemble verified workspace deliverables for final client review.',
        'Deliverable package published for client approval.',
        'devops',
        'High',
        endDate,
        now,
        now,
      );
      addDep.run(devopsTaskId, qaTaskId);
      createdTaskIds.push(devopsTaskId);

      db.prepare(`
        UPDATE projects
        SET status = 'in_progress',
            current_phase = 'Designing & Building',
            progress = 15,
            next_milestone = 'Design & Structure Plan',
            next_milestone_date = ?,
            next_client_action = 'Our team is now building your project. We will notify you as soon as your preview is ready.',
            last_activity_at = ?,
            updated_at = ?
        WHERE id = ?
      `).run(startDate, now, now, projectId);

      db.prepare(`
        INSERT INTO project_updates (id, project_id, title, summary, category, visible_to_client, created_at)
        VALUES (?, ?, 'We started building your project', 'Thank you for approving the plan. Our team has begun designing and building your software.', 'Milestone', 1, ?)
      `).run(`upd-${uuid()}`, projectId, now);
    })();

    notifyProjectClient(projectId, {
      title: 'Work has started on your project',
      description: 'Your approval was received and we began building.',
      targetRoute: `/projects/${projectId}/overview`,
      severity: 'success',
    });

    recordAuditEvent({
      actorRole: 'agent',
      action: 'project_manager.plan_created',
      resourceType: 'project',
      resourceId: projectId,
      projectId,
      metadata: { sprintId, taskCount: createdTaskIds.length },
    });

    return { sprintId, taskIds: createdTaskIds };
  },

  recomputeProjectProgress(projectId: string): void {
    const db = getDb();
    const tasks = db
      .prepare('SELECT status, milestone_id FROM tasks WHERE project_id = ?')
      .all(projectId) as Array<{ status: string; milestone_id: string | null }>;

    if (tasks.length === 0) return;

    const completed = tasks.filter((t) => t.status === 'completed').length;
    const progress = Math.min(100, Math.round((completed / tasks.length) * 100));
    const now = new Date().toISOString();

    const pendingDeliverables = (
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM deliverables WHERE project_id = ? AND status = 'pending_review'`,
        )
        .get(projectId) as { cnt: number }
    ).cnt;

    const hasRunningOrQueued = tasks.some(
      (t) => t.status === 'running' || t.status === 'queued',
    );

    const nextStatus =
      completed === tasks.length && pendingDeliverables > 0
        ? 'awaiting_approval'
        : completed === tasks.length && pendingDeliverables === 0
          ? 'completed'
          : hasRunningOrQueued
            ? 'in_progress'
            : 'in_progress';

    const nextPhase =
      nextStatus === 'awaiting_approval'
        ? 'Ready for Your Review'
        : nextStatus === 'completed'
          ? 'Completed & Ready'
          : 'Building & Testing';

    db.prepare(`
      UPDATE projects
      SET progress = ?,
          status = ?,
          current_phase = ?,
          last_activity_at = ?,
          updated_at = ?
      WHERE id = ?
    `).run(progress, nextStatus, nextPhase, now, now, projectId);

    // Update active sprint progress
    db.prepare(`
      UPDATE sprints
      SET progress = ?, status = ?
      WHERE project_id = ? AND status != 'completed'
    `).run(progress, completed === tasks.length ? 'completed' : 'active', projectId);

    // Update milestone progress
    const milestones = db
      .prepare('SELECT id FROM milestones WHERE project_id = ?')
      .all(projectId) as Array<{ id: string }>;

    for (const ms of milestones) {
      const msTasks = tasks.filter((t) => t.milestone_id === ms.id);
      if (msTasks.length === 0) continue;
      const msDone = msTasks.filter((t) => t.status === 'completed').length;
      const pct = Math.round((msDone / msTasks.length) * 100);
      const msStatus =
        pct === 100 ? 'completed' : msDone > 0 ? 'in_progress' : 'upcoming';
      db.prepare(
        `UPDATE milestones SET completion_percent = ?, status = ? WHERE id = ?`,
      ).run(pct, msStatus, ms.id);
    }
  },
};
