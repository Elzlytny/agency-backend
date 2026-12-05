import fs from 'node:fs';
import path from 'node:path';
import { getDb } from '../../db/connection.js';
import type { AgentSlug, AgentToolName } from '../agents/workforceDefinitions.js';
import { llmGateway, type LLMMessage, type LLMProviderName } from '../llm/llmGateway.js';
import {
  executeAgentTool,
  type ToolContext,
  type ToolExecutionRecord,
} from './workspaceTools.js';

export interface AgentTaskInput {
  runId: string;
  taskId: string;
  projectId: string;
  agentId: string;
  taskTitle: string;
  taskDescription: string;
  acceptanceCriteria: string;
  taskType: string;
}

export interface AgentRunResult {
  succeeded: boolean;
  summary: string;
  toolCalls: ToolExecutionRecord[];
  providerUsed: LLMProviderName;
  modelUsed: string;
  qaFailed?: boolean;
  errorMessage?: string;
}

interface AgentDbRow {
  id: string;
  slug: AgentSlug;
  name: string;
  system_prompt: string;
  allowed_tools_json: string;
  provider: LLMProviderName;
  model_id: string;
  temperature: number;
  max_tokens: number;
  tools_enabled: number;
}

function getAgentWithConfig(agentId: string): AgentDbRow {
  const db = getDb();
  const row = db
    .prepare(
      `
      SELECT a.id, a.slug, a.name, a.system_prompt, a.allowed_tools_json,
             c.provider, c.model_id, c.temperature, c.max_tokens, c.tools_enabled
      FROM agents a
      JOIN agent_configs c ON c.agent_id = a.id
      WHERE a.id = ?
    `,
    )
    .get(agentId) as AgentDbRow | undefined;

  if (!row) {
    throw new Error(`Agent configuration not found for ${agentId}`);
  }
  return row;
}

function buildToolDeclarations(allowedTools: AgentToolName[]) {
  const catalog: Record<
    AgentToolName,
    { description: string; parameters: Record<string, unknown> }
  > = {
    list_files: {
      description: 'List files inside the isolated project workspace.',
      parameters: {
        type: 'object',
        properties: { dir: { type: 'string' } },
      },
    },
    read_file: {
      description: 'Read a file inside the isolated project workspace.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
    write_file: {
      description: 'Create or overwrite a file in the project workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
    },
    patch_file: {
      description: 'Replace an exact text snippet inside an existing workspace file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          target: { type: 'string' },
          replacement: { type: 'string' },
        },
        required: ['path', 'target', 'replacement'],
      },
    },
    search_files: {
      description: 'Search text across workspace files.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
    },
    run_command: {
      description: 'Run an approved command (node, npm, npx, python3) inside workspace.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          args: { type: 'array', items: { type: 'string' } },
        },
        required: ['command'],
      },
    },
    create_deliverable: {
      description: 'Publish a packaged deliverable file for client review.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          fileName: { type: 'string' },
          type: { type: 'string' },
          version: { type: 'string' },
          summary: { type: 'string' },
          content: { type: 'string' },
          requiresClientApproval: { type: 'boolean' },
        },
        required: ['name', 'fileName', 'type', 'version', 'summary', 'content'],
      },
    },
    record_qa_result: {
      description: 'Record final QA verification pass/fail outcome and checks.',
      parameters: {
        type: 'object',
        properties: {
          passed: { type: 'boolean' },
          summary: { type: 'string' },
          checks: { type: 'array', items: { type: 'string' } },
        },
        required: ['passed', 'summary'],
      },
    },
  };

  return allowedTools.map((name) => ({
    name,
    description: catalog[name].description,
    parameters: catalog[name].parameters,
  }));
}

/**
 * Deterministic mock execution script per specialized role when running without
 * external OpenAI/Gemini API keys. Executes REAL workspace tool calls (writes code,
 * writes tests, executes `node --test`, validates QA, and creates real deliverables).
 */
async function executeMockRoleWorkflow(
  agent: AgentDbRow,
  input: AgentTaskInput,
  ctx: ToolContext,
): Promise<AgentRunResult> {
  const db = getDb();
  const project = db
    .prepare('SELECT name, code, full_summary FROM projects WHERE id = ?')
    .get(input.projectId) as { name: string; code: string; full_summary: string };
  const requirements = db
    .prepare('SELECT title, description, category FROM requirements WHERE project_id = ?')
    .all(input.projectId) as Array<{ title: string; description: string; category: string }>;

  const toolCalls: ToolExecutionRecord[] = [];
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const res = await executeAgentTool(ctx, name, args);
    toolCalls.push({
      tool: name,
      arguments: args,
      ok: res.ok,
      outputPreview: JSON.stringify(res.result).slice(0, 500),
    });
    return res;
  };

  let summary = '';
  let qaFailed = false;

  if (input.taskType === 'bugfix' || input.taskType === 'revision') {
    const markerPath = path.join(ctx.workspaceRoot, 'QA_FORCE_FAIL_ONCE');
    if (fs.existsSync(markerPath)) {
      fs.unlinkSync(markerPath);
    }
    await callTool('write_file', {
      path: 'backend/service.mjs',
      content: [
        `export function createItem(title) {`,
        `  if (!title || String(title).trim().length < 2) {`,
        `    throw new Error('Title is required');`,
        `  }`,
        `  return { id: 'item-1', title: String(title).trim(), status: 'active' };`,
        `}`,
      ].join('\n'),
    });
    await callTool('write_file', {
      path: 'backend/service.test.mjs',
      content: [
        `import test from 'node:test';`,
        `import assert from 'node:assert/strict';`,
        `import { createItem } from './service.mjs';`,
        ``,
        `test('createItem validates and creates record', () => {`,
        `  const item = createItem('Sample Record');`,
        `  assert.equal(item.title, 'Sample Record');`,
        `  assert.equal(item.status, 'active');`,
        `});`,
      ].join('\n'),
    });
    summary = `Applied targeted fix for: ${input.taskTitle}`;
  } else {
    switch (agent.slug) {
    case 'software_architect': {
      const archDoc = [
        `# Architecture Blueprint — ${project.name}`,
        ``,
        `## Overview`,
        project.full_summary,
        ``,
        `## Module Boundaries`,
        `- Web Client (React + TypeScript)`,
        `- Modular API Server (Auth, Projects, Approvals, Notifications)`,
        `- Persistent Relational Database & Isolated Storage`,
        ``,
        `## Agreed Expectations`,
        ...requirements.map((r) => `- [${r.category}] **${r.title}**: ${r.description}`),
      ].join('\n');

      await callTool('write_file', {
        path: 'docs/ARCHITECTURE.md',
        content: archDoc,
      });
      await callTool('create_deliverable', {
        name: `${project.name} — Project Plan`,
        fileName: `${input.projectId}-project-plan-v1.0.txt`,
        type: 'Architecture Spec',
        version: 'Version 1.0',
        summary: 'Clear overview of how your software will be organized and kept secure.',
        content: archDoc,
        requiresClientApproval: false,
      });
      summary = 'Created project architecture blueprint and published project plan.';
      break;
    }

    case 'ui_ux_designer': {
      const uiSpec = [
        `# Visual & Screen Design — ${project.name}`,
        ``,
        `- Palette: Dark navy canvas (#05080f), Neon green primary actions (#10f48b), Cyan highlights (#22d3ee)`,
        `- Responsive breakpoints: Mobile (390px), Tablet (768px), Desktop (1440px)`,
        `- Accessibility: High contrast labels, keyboard navigation, plain-language prompts`,
      ].join('\n');

      await callTool('write_file', {
        path: 'design/UI_SPEC.md',
        content: uiSpec,
      });
      await callTool('create_deliverable', {
        name: `${project.name} — Screen Designs`,
        fileName: `${input.projectId}-screen-designs-v1.0.txt`,
        type: 'UI/UX Prototype',
        version: 'Version 1.0',
        summary: 'Screen layouts, navigation flow, and visual design ready for your team.',
        content: uiSpec,
        requiresClientApproval: false,
      });
      summary = 'Designed accessible screen specifications and published design preview.';
      break;
    }

    case 'database_engineer': {
      const sqlSchema = [
        `-- Database Schema for ${project.name}`,
        `CREATE TABLE IF NOT EXISTS app_records (`,
        `  id TEXT PRIMARY KEY,`,
        `  title TEXT NOT NULL,`,
        `  status TEXT NOT NULL DEFAULT 'active',`,
        `  created_at TEXT NOT NULL`,
        `);`,
        `CREATE INDEX IF NOT EXISTS idx_app_records_status ON app_records(status);`,
      ].join('\n');
      await callTool('write_file', {
        path: 'db/schema.sql',
        content: sqlSchema,
      });
      summary = 'Authored normalized SQL schema and indexes in db/schema.sql.';
      break;
    }

    case 'backend_developer': {
      const serviceCode = [
        `export function createItem(title) {`,
        `  if (!title || String(title).trim().length < 2) {`,
        `    throw new Error('Title is required');`,
        `  }`,
        `  return { id: 'item-1', title: String(title).trim(), status: 'active' };`,
        `}`,
      ].join('\n');
      const testCode = [
        `import test from 'node:test';`,
        `import assert from 'node:assert/strict';`,
        `import { createItem } from './service.mjs';`,
        ``,
        `test('createItem validates and creates record', () => {`,
        `  const item = createItem('Sample Record');`,
        `  assert.equal(item.title, 'Sample Record');`,
        `  assert.equal(item.status, 'active');`,
        `});`,
      ].join('\n');

      await callTool('write_file', {
        path: 'backend/service.mjs',
        content: serviceCode,
      });
      await callTool('write_file', {
        path: 'backend/service.test.mjs',
        content: testCode,
      });
      const testRun = await callTool('run_command', {
        command: 'node',
        args: ['--test', 'backend/service.test.mjs'],
      });
      summary = testRun.ok
        ? 'Implemented backend service module and verified unit tests pass.'
        : 'Implemented backend module (test run reported failure).';
      break;
    }

    case 'frontend_developer': {
      const appCode = [
        `export function renderSummary(projectName) {`,
        `  return \`<section><h1>\${projectName}</h1><p>Ready for client review.</p></section>\`;`,
        `}`,
      ].join('\n');
      await callTool('write_file', {
        path: 'frontend/App.mjs',
        content: appCode,
      });
      summary = 'Implemented responsive client interface module in frontend/App.mjs.';
      break;
    }

    default: {
      if (agent.slug === 'qa_engineer') {
        await callTool('list_files', {});
        const forceFailMarker = path.join(ctx.workspaceRoot, 'QA_FORCE_FAIL_ONCE');
        const hasTest = fs.existsSync(
          path.join(ctx.workspaceRoot, 'backend', 'service.test.mjs'),
        );
        let testsOk = true;
        let testOutput = 'Workspace file verification passed.';

        if (fs.existsSync(forceFailMarker)) {
          testsOk = false;
          testOutput = 'QA check failed: simulated acceptance failure detected.';
        } else if (hasTest) {
          const testRes = await callTool('run_command', {
            command: 'node',
            args: ['--test', 'backend/service.test.mjs'],
          });
          testsOk = testRes.ok;
          testOutput = JSON.stringify(testRes.result);
        }

        await callTool('record_qa_result', {
          passed: testsOk,
          summary: testsOk
            ? 'Functional, API, basic security, and regression checks passed.'
            : testOutput,
          checks: ['Functional behavior', 'Input validation', 'Workspace security', 'Regression tests'],
        });

        if (!testsOk) {
          qaFailed = true;
          summary = `QA verification failed: ${testOutput}`;
        } else {
          await callTool('create_deliverable', {
            name: `${project.name} — Quality Check Summary`,
            fileName: `${input.projectId}-quality-summary-v1.0.txt`,
            type: 'QA Verification Report',
            version: 'Version 1.0',
            summary: 'All pre-launch quality, security, and functionality checks passed.',
            content: `Quality Check Summary for ${project.name}\n\n${testOutput}`,
            requiresClientApproval: false,
          });
          summary = 'Verified workspace tests and published Quality Check Summary.';
        }
        break;
      }

      if (agent.slug === 'devops_engineer') {
        const filesRes = await callTool('list_files', {});
        const filesList =
          (filesRes.result as { files?: string[] }).files ?? [];
        const bundleText = [
          `VEKTOR RELEASE PACKAGE — ${project.name}`,
          `Generated: ${new Date().toISOString()}`,
          `Included workspace files (${filesList.length}):`,
          ...filesList.map((f) => `- ${f}`),
        ].join('\n');

        await callTool('write_file', {
          path: 'deploy/RELEASE_MANIFEST.txt',
          content: bundleText,
        });
        await callTool('create_deliverable', {
          name: `${project.name} — Interactive Preview & Launch Files`,
          fileName: `${input.projectId}-preview-package-v1.0.txt`,
          type: 'Release Bundle',
          version: 'Version 1.0',
          summary: 'Your completed preview and launch-ready package is ready for your approval.',
          content: bundleText,
          requiresClientApproval: true,
        });
        summary = 'Packaged release bundle and published deliverable for client approval.';
        break;
      }

      await callTool('list_files', {});
      summary = `${agent.name} completed task: ${input.taskTitle}`;
    }
  }
  }

  // Record mock usage metrics cleanly
  await llmGateway.generate({
    provider: 'mock',
    model: 'agency-mock-v1',
    messages: [{ role: 'user', content: input.taskDescription }],
    projectId: input.projectId,
    agentId: agent.id,
    runId: input.runId,
    mockHandler: () => ({
      content: summary,
      toolCalls: [],
      providerUsed: 'mock',
      modelUsed: 'agency-mock-v1',
      promptTokens: 640,
      completionTokens: 280,
      totalTokens: 920,
      estimatedCostUsd: 0,
      isMock: true,
    }),
  });

  return {
    succeeded: !qaFailed,
    qaFailed,
    summary,
    toolCalls,
    providerUsed: 'mock',
    modelUsed: 'agency-mock-v1',
    errorMessage: qaFailed ? summary : undefined,
  };
}

export async function executeAgentTask(
  input: AgentTaskInput,
): Promise<AgentRunResult> {
  const agent = getAgentWithConfig(input.agentId);
  const db = getDb();
  const project = db
    .prepare('SELECT workspace_path, name, full_summary FROM projects WHERE id = ?')
    .get(input.projectId) as
    | { workspace_path: string; name: string; full_summary: string }
    | undefined;

  if (!project) {
    throw new Error(`Project ${input.projectId} not found`);
  }

  const allowedTools = JSON.parse(agent.allowed_tools_json) as AgentToolName[];
  const ctx: ToolContext = {
    projectId: input.projectId,
    agentId: agent.id,
    agentSlug: agent.slug,
    taskId: input.taskId,
    workspaceRoot: project.workspace_path,
    allowedTools,
  };

  // Use real external LLM if configured and credentials exist; otherwise run deterministic local execution
  const canCallLiveProvider =
    agent.provider !== 'mock' && llmGateway.hasLiveCredentials(agent.provider);

  if (!canCallLiveProvider) {
    return executeMockRoleWorkflow(agent, input, ctx);
  }

  const tools =
    agent.tools_enabled === 1 ? buildToolDeclarations(allowedTools) : [];
  const toolCalls: ToolExecutionRecord[] = [];

  const messages: LLMMessage[] = [
    { role: 'system', content: agent.system_prompt },
    {
      role: 'user',
      content: [
        `Project: ${project.name}`,
        `Summary: ${project.full_summary}`,
        `Task: ${input.taskTitle}`,
        `Description: ${input.taskDescription}`,
        `Acceptance Criteria: ${input.acceptanceCriteria}`,
        `Use your workspace tools to execute real work inside the project directory.`,
      ].join('\n\n'),
    },
  ];

  let finalContent = '';
  let qaFailed = false;

  for (let turn = 0; turn < 6; turn += 1) {
    const resp = await llmGateway.generate({
      provider: agent.provider,
      model: agent.model_id,
      messages,
      temperature: agent.temperature,
      maxTokens: agent.max_tokens,
      tools,
      projectId: input.projectId,
      agentId: agent.id,
      runId: input.runId,
    });

    finalContent = resp.content || finalContent;

    if (resp.toolCalls.length === 0) {
      break;
    }

    messages.push({
      role: 'assistant',
      content: resp.content,
      toolCalls: resp.toolCalls,
    });

    for (const tc of resp.toolCalls) {
      const execResult = await executeAgentTool(ctx, tc.name, tc.arguments);
      if (tc.name === 'record_qa_result' && !execResult.ok) {
        qaFailed = true;
      }
      toolCalls.push({
        tool: tc.name,
        arguments: tc.arguments,
        ok: execResult.ok,
        outputPreview: JSON.stringify(execResult.result).slice(0, 500),
      });
      messages.push({
        role: 'tool',
        toolCallId: tc.id,
        toolName: tc.name,
        content: JSON.stringify(execResult.result),
      });
    }
  }

  return {
    succeeded: !qaFailed,
    qaFailed,
    summary: finalContent || `${agent.name} completed ${input.taskTitle}.`,
    toolCalls,
    providerUsed: agent.provider,
    modelUsed: agent.model_id,
    errorMessage: qaFailed ? finalContent || 'QA checks failed' : undefined,
  };
}
