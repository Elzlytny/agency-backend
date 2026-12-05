import { v4 as uuid } from 'uuid';
import { env } from '../../config/env.js';
import { getDb } from '../../db/connection.js';
import { recordAuditEvent } from '../audit/auditService.js';
import { orchestratorService } from '../orchestrator/orchestratorService.js';
import { projectManagerService } from '../planning/projectManagerService.js';
import { executeAgentTask } from '../runtime/agentRuntime.js';

interface ClaimedTaskRow {
  id: string;
  project_id: string;
  assigned_agent_id: string;
  title: string;
  description: string;
  acceptance_criteria: string;
  task_type: string;
  attempts: number;
  max_attempts: number;
  timeout_ms: number;
}

class ExecutionEngine {
  private timer: NodeJS.Timeout | null = null;
  private isProcessing = false;
  private readonly workerId = `worker-${process.pid}`;
  private lastHeartbeatAt: string | null = null;

  recoverStaleTasks(): number {
    const db = getDb();
    const now = new Date().toISOString();
    const res = db
      .prepare(
        `
        UPDATE tasks
        SET status = 'queued', locked_by = NULL, locked_at = NULL, updated_at = ?
        WHERE status = 'running'
      `,
      )
      .run(now);

    if (res.changes > 0) {
      db.prepare(
        `
        UPDATE execution_runs
        SET status = 'timed_out', error_message = 'Recovered after server restart', finished_at = ?
        WHERE status = 'running'
      `,
      ).run(now);

      recordAuditEvent({
        actorRole: 'system',
        action: 'engine.recovered_stale_tasks',
        resourceType: 'engine',
        resourceId: this.workerId,
        metadata: { recoveredCount: res.changes },
      });
    }
    return res.changes;
  }

  claimNextEligibleTask(): ClaimedTaskRow | null {
    const db = getDb();
    const now = new Date().toISOString();

    return db.transaction((): ClaimedTaskRow | null => {
      // Find earliest queued task whose dependencies are ALL completed
      const candidate = db
        .prepare(
          `
          SELECT t.id, t.project_id, t.assigned_agent_id, t.title, t.description,
                 t.acceptance_criteria, t.task_type, t.attempts, t.max_attempts, t.timeout_ms
          FROM tasks t
          JOIN projects p ON p.id = t.project_id
          WHERE t.status = 'queued'
            AND p.status != 'on_hold'
            AND NOT EXISTS (
              SELECT 1
              FROM task_dependencies td
              JOIN tasks dep ON dep.id = td.depends_on_task_id
              WHERE td.task_id = t.id AND dep.status != 'completed'
            )
          ORDER BY
            CASE t.priority
              WHEN 'Critical' THEN 1
              WHEN 'High' THEN 2
              WHEN 'Medium' THEN 3
              ELSE 4
            END,
            t.created_at ASC
          LIMIT 1
        `,
        )
        .get() as ClaimedTaskRow | undefined;

      if (!candidate) return null;

      const updated = db
        .prepare(
          `
          UPDATE tasks
          SET status = 'running',
              attempts = attempts + 1,
              locked_by = ?,
              locked_at = ?,
              updated_at = ?
          WHERE id = ? AND status = 'queued'
        `,
        )
        .run(this.workerId, now, now, candidate.id);

      if (updated.changes === 0) return null;
      return { ...candidate, attempts: candidate.attempts + 1 };
    })();
  }

  private recordHeartbeat(): void {
    const now = new Date().toISOString();
    this.lastHeartbeatAt = now;
    try {
      const db = getDb();
      db.prepare(
        `
        INSERT INTO system_settings (key, value_json, updated_at)
        VALUES ('worker_heartbeat', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
      `,
      ).run(
        JSON.stringify({
          workerId: this.workerId,
          isProcessing: this.isProcessing,
          heartbeatAt: now,
        }),
        now,
      );
    } catch {
      // Ignore transient heartbeat errors
    }
  }

  async processNextTask(): Promise<boolean> {
    if (this.isProcessing) return false;
    this.isProcessing = true;
    this.recordHeartbeat();

    try {
      const task = this.claimNextEligibleTask();
      if (!task) return false;

      const db = getDb();
      const runId = `run-${uuid()}`;
      const startedAt = new Date().toISOString();

      const agentRow = db
        .prepare('SELECT provider, model_id FROM agent_configs WHERE agent_id = ?')
        .get(task.assigned_agent_id) as
        | { provider: string; model_id: string }
        | undefined;

      db.prepare(`
        INSERT INTO execution_runs (
          id, task_id, project_id, agent_id, worker_id, status,
          provider_used, model_used, input_payload_json, started_at
        ) VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)
      `).run(
        runId,
        task.id,
        task.project_id,
        task.assigned_agent_id,
        this.workerId,
        agentRow?.provider ?? 'mock',
        agentRow?.model_id ?? 'agency-mock-v1',
        JSON.stringify({
          taskTitle: task.title,
          taskType: task.task_type,
          attempt: task.attempts,
        }),
        startedAt,
      );

      const timeoutMs = task.timeout_ms || env.taskTimeoutMs;
      let runTimedOut = false;

      try {
        const result = await Promise.race([
          executeAgentTask({
            runId,
            taskId: task.id,
            projectId: task.project_id,
            agentId: task.assigned_agent_id,
            taskTitle: task.title,
            taskDescription: task.description,
            acceptanceCriteria: task.acceptance_criteria,
            taskType: task.task_type,
          }),
          new Promise<never>((_, reject) =>
            setTimeout(() => {
              runTimedOut = true;
              reject(new Error(`Task timed out after ${timeoutMs}ms`));
            }, timeoutMs),
          ),
        ]);

        const finishedAt = new Date().toISOString();

        // Check if task was cancelled while running
        const currentState = db
          .prepare('SELECT status FROM tasks WHERE id = ?')
          .get(task.id) as { status: string } | undefined;
        if (currentState?.status === 'cancelled') {
          db.prepare(
            `UPDATE execution_runs SET status = 'cancelled', finished_at = ? WHERE id = ?`,
          ).run(finishedAt, runId);
          return true;
        }

        if (result.succeeded) {
          db.transaction(() => {
            db.prepare(`
              UPDATE tasks
              SET status = 'completed',
                  result_summary = ?,
                  error_message = NULL,
                  locked_by = NULL,
                  locked_at = NULL,
                  updated_at = ?
              WHERE id = ?
            `).run(result.summary, finishedAt, task.id);

            db.prepare(`
              UPDATE execution_runs
              SET status = 'succeeded',
                  provider_used = ?,
                  model_used = ?,
                  output_payload_json = ?,
                  tool_calls_json = ?,
                  finished_at = ?
              WHERE id = ?
            `).run(
              result.providerUsed,
              result.modelUsed,
              JSON.stringify({ summary: result.summary }),
              JSON.stringify(result.toolCalls),
              finishedAt,
              runId,
            );
          })();

          // Client-friendly milestone/update entry on key deliverables
          if (task.task_type === 'devops') {
            db.prepare(`
              INSERT INTO project_updates (id, project_id, title, summary, category, visible_to_client, created_at)
              VALUES (?, ?, 'Your preview package is ready to review', 'We finished building and checking your software. Please review the files whenever you are ready.', 'Deliverable', 1, ?)
            `).run(`upd-${uuid()}`, task.project_id, finishedAt);
          } else if (task.task_type === 'qa') {
            db.prepare(`
              INSERT INTO project_updates (id, project_id, title, summary, category, visible_to_client, created_at)
              VALUES (?, ?, 'Quality and safety checks passed', 'Everything we built passed automated quality and safety verification.', 'Review', 1, ?)
            `).run(`upd-${uuid()}`, task.project_id, finishedAt);
          }

          projectManagerService.recomputeProjectProgress(task.project_id);
        } else {
          // Handle QA failure vs generic task failure
          const errorMsg = result.errorMessage ?? 'Task execution failed';
          db.transaction(() => {
            db.prepare(`
              UPDATE tasks
              SET status = 'failed',
                  error_message = ?,
                  locked_by = NULL,
                  locked_at = NULL,
                  updated_at = ?
              WHERE id = ?
            `).run(errorMsg, finishedAt, task.id);

            db.prepare(`
              UPDATE execution_runs
              SET status = 'failed',
                  provider_used = ?,
                  model_used = ?,
                  tool_calls_json = ?,
                  error_message = ?,
                  finished_at = ?
              WHERE id = ?
            `).run(
              result.providerUsed,
              result.modelUsed,
              JSON.stringify(result.toolCalls),
              errorMsg,
              finishedAt,
              runId,
            );
          })();

          if (result.qaFailed) {
            orchestratorService.handleQaFailure(
              task.project_id,
              task.id,
              errorMsg,
            );
          }
        }
      } catch (err) {
        const finishedAt = new Date().toISOString();
        const errorMsg = err instanceof Error ? err.message : 'Execution error';
        const canRetry = task.attempts < task.max_attempts;

        db.transaction(() => {
          db.prepare(`
            UPDATE tasks
            SET status = ?,
                error_message = ?,
                locked_by = NULL,
                locked_at = NULL,
                updated_at = ?
            WHERE id = ?
          `).run(canRetry ? 'queued' : 'failed', errorMsg, finishedAt, task.id);

          db.prepare(`
            UPDATE execution_runs
            SET status = ?,
                error_message = ?,
                finished_at = ?
            WHERE id = ?
          `).run(runTimedOut ? 'timed_out' : 'failed', errorMsg, finishedAt, runId);
        })();
      }

      return true;
    } finally {
      this.isProcessing = false;
    }
  }

  async drainQueueForTests(maxSteps = 20): Promise<number> {
    let executed = 0;
    for (let i = 0; i < maxSteps; i += 1) {
      const didWork = await this.processNextTask();
      if (!didWork) break;
      executed += 1;
    }
    return executed;
  }

  start(): void {
    this.recoverStaleTasks();
    if (this.timer) return;
    this.recordHeartbeat();
    this.timer = setInterval(() => {
      void this.processNextTask();
    }, env.workerPollMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getStatus() {
    let running = Boolean(this.timer);
    let workerId = this.workerId;
    let isProcessing = this.isProcessing;
    let lastHeartbeatAt = this.lastHeartbeatAt;

    if (!running) {
      try {
        const db = getDb();
        const row = db
          .prepare(
            `SELECT value_json FROM system_settings WHERE key = 'worker_heartbeat'`,
          )
          .get() as { value_json: string } | undefined;
        if (row) {
          const parsed = JSON.parse(row.value_json) as {
            workerId?: string;
            isProcessing?: boolean;
            heartbeatAt?: string;
          };
          if (parsed.heartbeatAt) {
            const ageMs = Date.now() - new Date(parsed.heartbeatAt).getTime();
            if (ageMs >= 0 && ageMs < 15000) {
              running = true;
              workerId = parsed.workerId ?? workerId;
              isProcessing = Boolean(parsed.isProcessing);
              lastHeartbeatAt = parsed.heartbeatAt;
            }
          }
        }
      } catch {
        // Ignore if DB unavailable
      }
    }

    return {
      workerId,
      running,
      isProcessing,
      lastHeartbeatAt,
    };
  }
}

export const executionEngine = new ExecutionEngine();
