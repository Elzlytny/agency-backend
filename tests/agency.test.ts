import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import {
  closeDb,
  ensureStorageDirectories,
  getDb,
  runMigrations,
} from '../src/db/connection.js';
import { seedDatabase } from '../src/db/seed.js';
import { executionEngine } from '../src/modules/engine/executionEngine.js';
import { llmGateway } from '../src/modules/llm/llmGateway.js';
import {
  executeAgentTool,
  resolveSafeWorkspacePath,
} from '../src/modules/runtime/workspaceTools.js';

let tempRoot = '';
let app: ReturnType<typeof createApp>;

beforeAll(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vektor-backend-test-'));
  const testDbPath = path.join(tempRoot, 'test.db');
  const testStorage = path.join(tempRoot, 'storage');

  // Override mutable test paths cleanly
  (env as { databasePath: string }).databasePath = testDbPath;
  (env as { storageRoot: string }).storageRoot = testStorage;

  ensureStorageDirectories(testStorage);
  const db = getDb(testDbPath);
  runMigrations(db);
  seedDatabase(db, testStorage);
  app = createApp();
});

afterAll(() => {
  executionEngine.stop();
  closeDb();
  if (tempRoot && fs.existsSync(tempRoot)) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

describe('Agency Backend — Auth, Security, Runtime, Engine & Full Lifecycle', () => {
  let clientAToken = '';
  let clientBToken = '';
  let ownerToken = '';
  let newProjectId = '';

  it('registers clients, authenticates owner, and isolates owner routes', async () => {
    const regA = await request(app).post('/api/auth/register').send({
      name: 'Taylor Brooks',
      email: 'taylor@acme-launch.io',
      password: 'StrongPassword123!',
      company: 'Acme Launch Co',
    });
    expect(regA.status).toBe(201);
    expect(regA.body.user.role).toBe('client');
    clientAToken = regA.body.token;

    const regB = await request(app).post('/api/auth/register').send({
      name: 'Jordan Lee',
      email: 'jordan@rival-corp.io',
      password: 'StrongPassword123!',
      company: 'Rival Corp',
    });
    expect(regB.status).toBe(201);
    clientBToken = regB.body.token;

    const clientDeniedOwner = await request(app)
      .get('/api/owner/overview')
      .set('Authorization', `Bearer ${clientAToken}`);
    expect(clientDeniedOwner.status).toBe(403);

    const ownerLogin = await request(app).post('/api/auth/login').send({
      email: 'owner@vektor.studio',
      password: 'VektorOwner2026!',
      expectedRole: 'owner',
    });
    expect(ownerLogin.status).toBe(200);
    expect(ownerLogin.body.user.role).toBe('owner');
    ownerToken = ownerLogin.body.token;
  });

  it('supports password recovery flow securely', async () => {
    const forgot = await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: 'taylor@acme-launch.io' });
    expect(forgot.status).toBe(200);
    expect(forgot.body.devResetToken).toBeTruthy();

    const reset = await request(app).post('/api/auth/reset-password').send({
      token: forgot.body.devResetToken,
      newPassword: 'UpdatedPassword123!',
    });
    expect(reset.status).toBe(200);

    const relogin = await request(app).post('/api/auth/login').send({
      email: 'taylor@acme-launch.io',
      password: 'UpdatedPassword123!',
    });
    expect(relogin.status).toBe(200);
    clientAToken = relogin.body.token;
  });

  it('executes full client workflow: create project -> BA requirements -> approval -> planning -> orchestration -> real agent execution -> deliverables -> client approval', async () => {
    const createRes = await request(app)
      .post('/api/projects')
      .set('Authorization', `Bearer ${clientAToken}`)
      .send({
        name: 'Acme Invoice Tracker',
        idea: 'We want a mobile-friendly web portal to track client invoices, send payment alerts, and export monthly reports.',
      });

    expect(createRes.status).toBe(201);
    newProjectId = createRes.body.project.id;
    expect(createRes.body.project.requirements.length).toBeGreaterThanOrEqual(2);
    expect(createRes.body.project.status).toBe('Awaiting Approval');

    // Enforce client isolation: Client B cannot view or approve Client A's project
    const forbiddenRead = await request(app)
      .get(`/api/projects/${newProjectId}`)
      .set('Authorization', `Bearer ${clientBToken}`);
    expect(forbiddenRead.status).toBe(403);

    // Client A approves all proposed requirements
    const reqs = createRes.body.project.requirements as Array<{ id: string }>;
    for (const reqItem of reqs) {
      const aprRes = await request(app)
        .post(`/api/projects/${newProjectId}/requirements/${reqItem.id}/decision`)
        .set('Authorization', `Bearer ${clientAToken}`)
        .send({ decision: 'Approved' });
      expect(aprRes.status).toBe(200);
    }

    // Verify Project Manager created tasks and Orchestrator assigned specialists
    const ownerProjects = await request(app)
      .get('/api/owner/projects')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(ownerProjects.status).toBe(200);
    const createdProjOwner = ownerProjects.body.projects.find(
      (p: { id: string }) => p.id === newProjectId,
    );
    expect(createdProjOwner.assignedAgents.length).toBeGreaterThanOrEqual(6);

    // Drain Execution Engine queue deterministically
    const executedCount = await executionEngine.drainQueueForTests(20);
    expect(executedCount).toBeGreaterThanOrEqual(5);

    // Verify real workspace files were created inside isolated workspace
    const wsPath = path.join(env.storageRoot, 'workspaces', newProjectId);
    expect(fs.existsSync(path.join(wsPath, 'docs', 'ARCHITECTURE.md'))).toBe(true);
    expect(fs.existsSync(path.join(wsPath, 'backend', 'service.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(wsPath, 'deploy', 'RELEASE_MANIFEST.txt'))).toBe(true);

    // Verify client receives deliverables and can download & approve them
    const projRes = await request(app)
      .get(`/api/projects/${newProjectId}`)
      .set('Authorization', `Bearer ${clientAToken}`);
    expect(projRes.status).toBe(200);
    const deliverables = projRes.body.project.deliverables as Array<{
      id: string;
      status: string;
    }>;
    expect(deliverables.length).toBeGreaterThanOrEqual(2);

    const pendingDel = deliverables.find((d) => d.status === 'Pending Review');
    expect(pendingDel).toBeTruthy();

    const dlRes = await request(app)
      .get(`/api/projects/${newProjectId}/deliverables/${pendingDel!.id}/download`)
      .set('Authorization', `Bearer ${clientAToken}`);
    expect(dlRes.status).toBe(200);

    const approveDel = await request(app)
      .post(`/api/projects/${newProjectId}/deliverables/${pendingDel!.id}/decision`)
      .set('Authorization', `Bearer ${clientAToken}`)
      .send({ decision: 'Approved' });
    expect(approveDel.status).toBe(200);
    expect(approveDel.body.project.status).toBe('Completed');
    expect(approveDel.body.project.progress).toBe(100);
  });

  it('handles QA failure -> automatic bugfix routing -> QA retest pass', async () => {
    // Seed a QA failure marker on the workspace and enqueue a QA task
    const wsPath = path.join(env.storageRoot, 'workspaces', newProjectId);
    fs.writeFileSync(path.join(wsPath, 'QA_FORCE_FAIL_ONCE'), 'fail once', 'utf8');

    const db = getDb();
    const qaTaskId = `tsk-qa-fail-test`;
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO tasks (
        id, project_id, assigned_agent_id, title, description, acceptance_criteria,
        task_type, priority, status, attempts, max_attempts, due_date, created_at, updated_at
      ) VALUES (?, ?, 'agent-qa-engineer', 'QA regression check', 'Verify test suite.', 'All pass', 'qa', 'Critical', 'queued', 0, 3, '2026-12-20', ?, ?)
    `).run(qaTaskId, newProjectId, now, now);

    // Step 1: QA task runs and fails -> Orchestrator routes bugfix + QA retest
    await executionEngine.drainQueueForTests(10);

    const failedQa = db
      .prepare('SELECT status FROM tasks WHERE id = ?')
      .get(qaTaskId) as { status: string };
    expect(failedQa.status).toBe('failed');

    const autoFix = db
      .prepare(
        `SELECT status FROM tasks WHERE project_id = ? AND task_type = 'bugfix'`,
      )
      .get(newProjectId) as { status: string } | undefined;
    expect(autoFix?.status).toBe('completed');

    const retest = db
      .prepare(
        `SELECT status FROM tasks WHERE project_id = ? AND title = 'QA retest after fix'`,
      )
      .get(newProjectId) as { status: string } | undefined;
    expect(retest?.status).toBe('completed');
  });

  it('handles targeted client revisions without rebuilding whole project', async () => {
    const revRes = await request(app)
      .post(`/api/projects/${newProjectId}/revisions`)
      .set('Authorization', `Bearer ${clientAToken}`)
      .send({
        type: 'Minor Revision',
        title: 'Adjust header button label',
        description: 'Change the top right button label to Export Summary.',
        priority: 'Medium',
      });
    expect(revRes.status).toBe(201);
    expect(revRes.body.project.requests[0].title).toBe('Adjust header button label');

    const ran = await executionEngine.drainQueueForTests(5);
    expect(ran).toBe(2); // targeted fix + targeted QA verify
  });

  it('enforces workspace sandboxing, path traversal blocking, and tool permissions', async () => {
    const wsPath = path.join(env.storageRoot, 'workspaces', newProjectId);
    expect(() => resolveSafeWorkspacePath(wsPath, '../../etc/passwd')).toThrow();
    expect(() => resolveSafeWorkspacePath(wsPath, '/etc/passwd')).toThrow();

    const deniedTool = await executeAgentTool(
      {
        projectId: newProjectId,
        agentId: 'agent-orchestrator',
        agentSlug: 'agency_orchestrator',
        workspaceRoot: wsPath,
        allowedTools: ['list_files', 'read_file'],
      },
      'write_file',
      { path: 'hack.txt', content: 'nope' },
    );
    expect(deniedTool.ok).toBe(false);

    const blockedCmd = await executeAgentTool(
      {
        projectId: newProjectId,
        agentId: 'agent-backend-developer',
        agentSlug: 'backend_developer',
        workspaceRoot: wsPath,
        allowedTools: ['run_command'],
      },
      'run_command',
      { command: 'rm', args: ['-rf', '/'] },
    );
    expect(blockedCmd.ok).toBe(false);
  });

  it('recovers stale running tasks and supports voice audio upload with isolation', async () => {
    const db = getDb();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO tasks (
        id, project_id, assigned_agent_id, title, description, task_type, priority,
        status, attempts, max_attempts, locked_by, locked_at, due_date, created_at, updated_at
      ) VALUES ('tsk-stale-1', ?, 'agent-backend-developer', 'Stale crash test', 'Simulate crash', 'backend', 'Low', 'running', 1, 3, 'dead-worker', ?, '2026-12-20', ?, ?)
    `).run(newProjectId, now, now, now);

    const recovered = executionEngine.recoverStaleTasks();
    expect(recovered).toBe(1);

    // Cancel the recovered task via owner endpoint
    const cancelRes = await request(app)
      .post('/api/owner/tasks/tsk-stale-1/cancel')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(cancelRes.status).toBe(200);

    // Voice audio upload and authenticated streaming
    const voiceRes = await request(app)
      .post(`/api/conversations/${newProjectId}/voice`)
      .set('Authorization', `Bearer ${clientAToken}`)
      .field('durationSeconds', '4')
      .field('label', 'Client Voice Check')
      .attach('audio', Buffer.from('RIFF....WAVEfmt '), {
        filename: 'note.wav',
        contentType: 'audio/wav',
      });
    expect(voiceRes.status).toBe(201);
    const voiceMsg = voiceRes.body.conversation.messages.find(
      (m: { kind: string }) => m.kind === 'voice',
    );
    expect(voiceMsg).toBeTruthy();

    // Client B cannot access Client A's audio recording
    const forbiddenAudio = await request(app)
      .get(voiceMsg.voiceAttachment.audioUrl)
      .set('Authorization', `Bearer ${clientBToken}`);
    expect(forbiddenAudio.status).toBe(403);

    const allowedAudio = await request(app)
      .get(voiceMsg.voiceAttachment.audioUrl)
      .set('Authorization', `Bearer ${clientAToken}`);
    expect(allowedAudio.status).toBe(200);
  });

  it('masks provider keys, updates per-agent LLM config, and tracks usage/audit logs', async () => {
    const putKey = await request(app)
      .put('/api/owner/providers/openai')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        apiKey: 'sk-test-secret-key-9999',
        enabled: true,
      });
    expect(putKey.status).toBe(200);

    const providers = await request(app)
      .get('/api/owner/providers')
      .set('Authorization', `Bearer ${ownerToken}`);
    const openaiProv = providers.body.providers.find(
      (p: { provider: string }) => p.provider === 'openai',
    );
    expect(openaiProv.hasApiKey).toBe(true);
    expect(openaiProv.keyHint).toBe('sk-t••••9999');
    expect(JSON.stringify(providers.body)).not.toContain('sk-test-secret-key-9999');

    // Reset openai back to disabled so mock continues working cleanly
    await request(app)
      .put('/api/owner/providers/openai')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ enabled: false });

    const cfgRes = await request(app)
      .patch('/api/owner/agents/agent-software-architect/config')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        provider: 'mock',
        modelId: 'agency-mock-v1',
        temperature: 0.25,
        maxTokens: 4096,
        toolsEnabled: true,
      });
    expect(cfgRes.status).toBe(200);

    const usageRes = await request(app)
      .get('/api/owner/usage')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(usageRes.status).toBe(200);
    expect(usageRes.body.byAgent.length).toBeGreaterThan(0);

    const auditRes = await request(app)
      .get('/api/owner/audit-logs')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(auditRes.status).toBe(200);
    expect(auditRes.body.logs.length).toBeGreaterThan(0);

    // Direct LLMGateway mock test
    const llmOut = await llmGateway.generate({
      provider: 'mock',
      model: 'agency-mock-v1',
      messages: [{ role: 'user', content: 'Verify accounting' }],
    });
    expect(llmOut.isMock).toBe(true);
    expect(llmOut.totalTokens).toBeGreaterThan(0);
  });
});
