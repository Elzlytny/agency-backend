import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { env } from '../config/env.js';
import {
  MODEL_CATALOG,
  PERMANENT_AGENTS,
} from '../modules/agents/workforceDefinitions.js';
import {
  encryptSecret,
  hashPassword,
  maskApiKey,
} from '../utils/crypto.js';
import {
  closeDb,
  ensureStorageDirectories,
  getDb,
  runMigrations,
} from './connection.js';

function writeDeliverableFile(
  storageRoot: string,
  projectId: string,
  fileName: string,
  content: string,
): { filePath: string; sizeBytes: number; sizeLabel: string } {
  const dir = path.join(storageRoot, 'deliverables', projectId);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, fileName);
  fs.writeFileSync(filePath, content, 'utf8');
  const sizeBytes = Buffer.byteLength(content, 'utf8');
  const sizeLabel =
    sizeBytes > 1024
      ? `${(sizeBytes / 1024).toFixed(1)} KB`
      : `${sizeBytes} B`;
  return { filePath, sizeBytes, sizeLabel };
}

function writeWorkspaceFile(
  storageRoot: string,
  projectId: string,
  relPath: string,
  content: string,
): void {
  const fullPath = path.join(storageRoot, 'workspaces', projectId, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
}

export function seedDatabase(
  db: Database.Database,
  storageRoot = env.storageRoot,
): void {
  ensureStorageDirectories(storageRoot);
  const now = new Date('2026-12-06T00:00:00+02:00').toISOString();

  // 1. Providers
  const insertProvider = db.prepare(`
    INSERT OR IGNORE INTO provider_configs (
      id, provider, display_name, encrypted_api_key, key_hint, base_url, enabled, available_models_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertProvider.run(
    'prov-openai',
    'openai',
    'OpenAI',
    env.openAiApiKey ? encryptSecret(env.openAiApiKey) : '',
    env.openAiApiKey ? maskApiKey(env.openAiApiKey) : '',
    'https://api.openai.com/v1',
    env.openAiApiKey ? 1 : 0,
    JSON.stringify(MODEL_CATALOG.openai),
    now,
  );

  insertProvider.run(
    'prov-gemini',
    'gemini',
    'Google Gemini',
    env.geminiApiKey ? encryptSecret(env.geminiApiKey) : '',
    env.geminiApiKey ? maskApiKey(env.geminiApiKey) : '',
    'https://generativelanguage.googleapis.com/v1beta',
    env.geminiApiKey ? 1 : 0,
    JSON.stringify(MODEL_CATALOG.gemini),
    now,
  );

  insertProvider.run(
    'prov-mock',
    'mock',
    'Agency Local Execution (Mock)',
    '',
    'local-dev',
    '',
    1,
    JSON.stringify(MODEL_CATALOG.mock),
    now,
  );

  // 2. Permanent 10-Agent Workforce + Per-Agent Model Configuration
  const insertAgent = db.prepare(`
    INSERT OR IGNORE INTO agents (
      id, slug, name, role_title, description, system_prompt, allowed_tools_json, is_permanent, enabled, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?)
  `);

  const insertAgentConfig = db.prepare(`
    INSERT OR IGNORE INTO agent_configs (
      agent_id, provider, model_id, temperature, max_tokens, streaming_enabled, tools_enabled, updated_at
    ) VALUES (?, ?, ?, ?, 4096, 1, 1, ?)
  `);

  const defaultProvider = env.openAiApiKey
    ? 'openai'
    : env.geminiApiKey
      ? 'gemini'
      : 'mock';

  for (const agent of PERMANENT_AGENTS) {
    insertAgent.run(
      agent.id,
      agent.slug,
      agent.name,
      agent.roleTitle,
      agent.description,
      agent.systemPrompt,
      JSON.stringify(agent.allowedTools),
      now,
    );

    const modelId =
      defaultProvider === 'openai'
        ? agent.defaultModel
        : defaultProvider === 'gemini'
          ? 'gemini-2.5-flash'
          : 'agency-mock-v1';

    insertAgentConfig.run(
      agent.id,
      defaultProvider,
      modelId,
      agent.temperature,
      now,
    );
  }

  // 3. System Settings
  db.prepare(
    `INSERT OR IGNORE INTO system_settings (key, value_json, updated_at) VALUES (?, ?, ?)`,
  ).run(
    'agency_profile',
    JSON.stringify({
      agencyName: 'Vektor Software Agency',
      supportEmail: 'desk@vektor.studio',
      voiceProvider: env.voiceProvider,
      autoRunExecutionEngine: true,
      maxConcurrentWorkers: 2,
    }),
    now,
  );

  // Check if users already seeded
  const existingUser = db
    .prepare('SELECT id FROM users WHERE email = ?')
    .get('owner@vektor.studio');
  if (existingUser) {
    return;
  }

  // 4. Seed Owner & Demo Client Users
  const ownerId = 'user-owner-1';
  const clientUserId = 'user-client-elena';
  const clientId = 'client-meridian';

  db.prepare(`
    INSERT INTO users (id, email, password_hash, role, name, avatar_initials, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    ownerId,
    'owner@vektor.studio',
    hashPassword('VektorOwner2026!'),
    'owner',
    'Alex Mercer',
    'AM',
    now,
    now,
  );

  db.prepare(`
    INSERT INTO users (id, email, password_hash, role, name, avatar_initials, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    clientUserId,
    'elena.vance@meridianfin.io',
    hashPassword('meridian-demo-2026'),
    'client',
    'Elena Vance',
    'EV',
    now,
    now,
  );

  db.prepare(`
    INSERT INTO clients (id, user_id, company, job_title, phone, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    clientId,
    clientUserId,
    'Meridian Holdings',
    'VP of Product',
    '+1-555-0148',
    now,
  );

  // 5. Seed Realistic Projects (matching the client experience)
  const projects = [
    {
      id: 'meridian-treasury',
      code: 'MRD-204',
      name: 'Meridian Treasury Portal',
      shortDescription:
        'A clear financial dashboard to track company cash across currencies and review daily payments.',
      fullSummary:
        'A private web portal where your finance team can check bank balances in multiple currencies, approve larger payments safely, and download clean accounting reports.',
      status: 'in_progress',
      progress: 72,
      currentPhase: 'Building & Testing',
      timelineLabel: 'Oct 12 – Dec 22, 2026',
      startDate: '2026-10-12',
      targetCompletionDate: '2026-12-22',
      nextMilestone: 'Payment Approvals & Accounting Reports',
      nextMilestoneDate: '2026-12-11',
      nextClientAction:
        'Please review 2 upcoming feature details and let us know if the new preview version looks right.',
      lastActivityAt: '2026-12-05T21:40:00+02:00',
    },
    {
      id: 'northstar-telemetry',
      code: 'NST-118',
      name: 'Northstar Fleet Tracker',
      shortDescription:
        'Live delivery truck map and instant temperature alerts for refrigerated cargo.',
      fullSummary:
        'A live monitoring portal tracking 4,200 refrigerated delivery trucks across North America and sending instant alerts if cargo gets too warm.',
      status: 'awaiting_approval',
      progress: 88,
      currentPhase: 'Final Review Before Launch',
      timelineLabel: 'Sep 18 – Dec 15, 2026',
      startDate: '2026-09-18',
      targetCompletionDate: '2026-12-15',
      nextMilestone: 'Launch Day & Team Handover',
      nextMilestoneDate: '2026-12-15',
      nextClientAction:
        'Please review the Final Quality Summary and Launch Files so we can schedule your launch.',
      lastActivityAt: '2026-12-05T20:15:00+02:00',
    },
    {
      id: 'pulsecare-intake',
      code: 'PLS-309',
      name: 'PulseCare Patient Check-In',
      shortDescription:
        'Easy digital check-in for clinic visitors with photo insurance card scanning.',
      fullSummary:
        'A tablet and mobile check-in experience helping patients register in under two minutes across 28 neighborhood clinics.',
      status: 'in_progress',
      progress: 46,
      currentPhase: 'Designing Screens & Clinic Sync',
      timelineLabel: 'Nov 04, 2026 – Jan 28, 2027',
      startDate: '2026-11-04',
      targetCompletionDate: '2027-01-28',
      nextMilestone: 'Insurance Card Scan & Clinic Test',
      nextMilestoneDate: '2026-12-19',
      nextClientAction:
        'Please review our readable large-text option and confirm the 90-second kiosk reset rule.',
      lastActivityAt: '2026-12-05T15:05:00+02:00',
    },
    {
      id: 'vanguard-vault',
      code: 'VGD-092',
      name: 'Vanguard Document Vault',
      shortDescription:
        'A secure place to store audit documents and share temporary access links with reviewers.',
      fullSummary:
        'Completed document vault helping your company keep audit paperwork organized and share time-limited guest links with outside reviewers.',
      status: 'completed',
      progress: 100,
      currentPhase: 'Completed & Live',
      timelineLabel: 'Jul 08 – Nov 15, 2026',
      startDate: '2026-07-08',
      targetCompletionDate: '2026-11-15',
      nextMilestone: 'Support & Care Period',
      nextMilestoneDate: '2026-12-30',
      nextClientAction: 'Everything is approved and live. No action needed.',
      lastActivityAt: '2026-11-16T12:00:00+02:00',
    },
  ];

  const insertProject = db.prepare(`
    INSERT INTO projects (
      id, client_id, code, name, short_description, full_summary, status, progress,
      current_phase, timeline_label, start_date, target_completion_date,
      next_milestone, next_milestone_date, next_client_action, workspace_path,
      last_activity_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const p of projects) {
    const wsPath = path.join(storageRoot, 'workspaces', p.id);
    fs.mkdirSync(wsPath, { recursive: true });
    writeWorkspaceFile(
      storageRoot,
      p.id,
      'README.md',
      `# ${p.name} (${p.code})\n\n${p.fullSummary}\n`,
    );

    insertProject.run(
      p.id,
      clientId,
      p.code,
      p.name,
      p.shortDescription,
      p.fullSummary,
      p.status,
      p.progress,
      p.currentPhase,
      p.timelineLabel,
      p.startDate,
      p.targetCompletionDate,
      p.nextMilestone,
      p.nextMilestoneDate,
      p.nextClientAction,
      wsPath,
      p.lastActivityAt,
      now,
      now,
    );
  }

  // Conditional agent assignments per project
  const insertAssign = db.prepare(`
    INSERT INTO project_agent_assignments (id, project_id, agent_id, reason, assigned_at, active)
    VALUES (?, ?, ?, ?, ?, 1)
  `);
  const meridianAgents = [
    ['agent-orchestrator', 'Workforce coordination'],
    ['agent-business-analyst', 'Client discovery & requirement clarification'],
    ['agent-project-manager', 'Sprint & milestone planning'],
    ['agent-software-architect', 'Multi-currency security architecture'],
    ['agent-frontend-developer', 'Treasury portal UI implementation'],
    ['agent-backend-developer', 'Approval policy & ledger export API'],
    ['agent-qa-engineer', 'Regression & security verification'],
  ];
  for (const [agentId, reason] of meridianAgents) {
    insertAssign.run(
      `asgn-mrd-${agentId}`,
      'meridian-treasury',
      agentId,
      reason,
      now,
    );
  }
  for (const [agentId, reason] of [
    ['agent-orchestrator', 'Release coordination'],
    ['agent-business-analyst', 'Client sign-off liaison'],
    ['agent-qa-engineer', 'Pre-launch soak & regression tests'],
    ['agent-devops-engineer', 'Release bundle & launch preparation'],
  ]) {
    insertAssign.run(
      `asgn-nst-${agentId}`,
      'northstar-telemetry',
      agentId,
      reason,
      now,
    );
  }

  // Sprints & Milestones
  db.prepare(`
    INSERT INTO sprints (id, project_id, name, goal, start_date, end_date, status, progress, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
  `).run(
    'sprint-mrd-6',
    'meridian-treasury',
    'Current Focus — Payment Approvals & Reports',
    'Finishing two-person payment approval rules and automatic accounting spreadsheet exports.',
    '2026-12-01',
    '2026-12-12',
    68,
    now,
  );
  db.prepare(`
    INSERT INTO sprints (id, project_id, name, goal, start_date, end_date, status, progress, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
  `).run(
    'sprint-nst-8',
    'northstar-telemetry',
    'Current Focus — Final Checks & Launch Prep',
    'Completing final reliability checks and getting your final go-ahead for launch.',
    '2026-11-25',
    '2026-12-09',
    92,
    now,
  );
  db.prepare(`
    INSERT INTO sprints (id, project_id, name, goal, start_date, end_date, status, progress, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
  `).run(
    'sprint-pls-3',
    'pulsecare-intake',
    'Current Focus — Patient Check-In Screens',
    'Finishing the step-by-step check-in screens and insurance photo scan.',
    '2026-11-28',
    '2026-12-12',
    52,
    now,
  );
  db.prepare(`
    INSERT INTO sprints (id, project_id, name, goal, start_date, end_date, status, progress, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'completed', ?, ?)
  `).run(
    'sprint-vgd-1',
    'vanguard-vault',
    'Post-Launch Care & Support',
    '30-day complimentary check-ins and support after launch.',
    '2026-11-15',
    '2026-12-15',
    100,
    now,
  );

  const insertMs = db.prepare(`
    INSERT INTO milestones (id, project_id, sprint_id, title, summary, target_date, status, completion_percent, sort_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertMs.run('ms-mrd-1', 'meridian-treasury', null, 'Design Plan & Visual Direction', 'Agreed on the visual layout, navigation, and bank connection plan.', '2026-10-28', 'completed', 100, 1);
  insertMs.run('ms-mrd-2', 'meridian-treasury', null, 'Sign-In & Live Bank Balances', 'Finished secure company login and connected daily account balances.', '2026-11-18', 'completed', 100, 2);
  insertMs.run('ms-mrd-3', 'meridian-treasury', 'sprint-mrd-6', 'Payment Approvals & Accounting Reports', 'Adding two-person payment checks, currency summaries, and export files.', '2026-12-11', 'in_progress', 74, 3);
  insertMs.run('ms-mrd-4', 'meridian-treasury', null, 'Final Safety Check & Launch', 'Thorough safety testing and preparing everything for your team to go live.', '2026-12-22', 'upcoming', 10, 4);

  insertMs.run('ms-nst-1', 'northstar-telemetry', null, 'Truck Sensor Setup', 'Connected truck temperature sensors and saved trip histories.', '2026-10-15', 'completed', 100, 1);
  insertMs.run('ms-nst-2', 'northstar-telemetry', null, 'Live Fleet Map & Alerts', 'Built the live truck map and instant temperature alert system.', '2026-11-20', 'completed', 100, 2);
  insertMs.run('ms-nst-3', 'northstar-telemetry', 'sprint-nst-8', 'Launch Day & Team Handover', 'Waiting for your final approval on the test summary and launch files.', '2026-12-15', 'in_progress', 85, 3);

  insertMs.run('ms-pls-1', 'pulsecare-intake', null, 'Privacy Plan & Check-In Layout', 'Completed privacy guidelines and the 5-step patient check-in design.', '2026-11-22', 'completed', 100, 1);
  insertMs.run('ms-pls-2', 'pulsecare-intake', 'sprint-pls-3', 'Insurance Card Scan & Clinic Test', 'Building photo card upload and connecting safely to the clinic test system.', '2026-12-19', 'in_progress', 48, 2);
  insertMs.run('ms-pls-3', 'pulsecare-intake', null, 'First Three Clinics Trial', 'Rolling out to three pilot clinics with simple staff guides.', '2027-01-28', 'upcoming', 0, 3);

  insertMs.run('ms-vgd-1', 'vanguard-vault', null, 'Document Vault & Guest Links', 'Built private document folders and temporary guest reviewer access.', '2026-10-10', 'completed', 100, 1);
  insertMs.run('ms-vgd-2', 'vanguard-vault', 'sprint-vgd-1', 'Launch & Team Handover', 'Approved by your team and handed over with easy-to-follow user guides.', '2026-11-15', 'completed', 100, 2);

  // Requirements + Approvals
  const insertReq = db.prepare(`
    INSERT INTO requirements (id, project_id, code, title, description, category, priority, status, updated_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertApproval = db.prepare(`
    INSERT INTO approvals (id, project_id, target_type, target_id, title, description, status, decided_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const reqSeeds: Array<[string, string, string, string, string, string, string, string, string]> = [
    ['req-mrd-1', 'meridian-treasury', 'ITEM-1', 'Company sign-in with extra security', 'Team members sign in with their company account, with an extra security step before approving payments over $50,000.', 'Security', 'Critical', 'approved', '2026-11-18T14:20:00+02:00'],
    ['req-mrd-2', 'meridian-treasury', 'ITEM-2', 'Daily currency balance overview', 'Show clear totals for USD, EUR, GBP, and JPY right on the home screen, including how much changed since yesterday.', 'Core Feature', 'High', 'approved', '2026-11-26T10:15:00+02:00'],
    ['req-mrd-3', 'meridian-treasury', 'ITEM-3', 'Two-person approval for large payments', 'Let finance managers require a second person to approve transfers above a chosen dollar amount for each office.', 'Security', 'Critical', 'pending_review', '2026-12-05T16:30:00+02:00'],
    ['req-mrd-4', 'meridian-treasury', 'ITEM-4', 'Nightly spreadsheet export for accounting', 'Automatically prepare a clean nightly summary file that imports smoothly into your accounting software.', 'Integration', 'Medium', 'pending_review', '2026-12-05T18:10:00+02:00'],
    ['req-mrd-5', 'meridian-treasury', 'ITEM-5', 'Fast search across past payments', 'Filter through hundreds of thousands of past payment records by date or company office without waiting.', 'Performance', 'High', 'approved', '2026-11-30T11:45:00+02:00'],
    ['req-nst-1', 'northstar-telemetry', 'ITEM-1', 'Instant text alerts for temperature changes', 'Send a text message within 15 seconds if any truck’s cooling unit moves outside safe temperatures.', 'Core Feature', 'Critical', 'approved', '2026-10-14T12:00:00+02:00'],
    ['req-nst-2', 'northstar-telemetry', 'ITEM-2', 'Save readings when trucks lose cell signal', 'Truck sensors keep up to 3 days of readings during dead zones and upload everything once back in range.', 'Integration', 'High', 'approved', '2026-11-05T09:30:00+02:00'],
    ['req-nst-3', 'northstar-telemetry', 'ITEM-3', 'One-click trip safety certificate', 'Let dispatchers download a clean PDF proof-of-temperature report for each completed delivery.', 'UX / UI', 'High', 'pending_review', '2026-12-05T14:00:00+02:00'],
    ['req-pls-1', 'pulsecare-intake', 'ITEM-1', 'Automatic privacy wipe on lobby tablets', 'Keep patient info private and automatically clear the tablet screen as soon as someone finishes or steps away.', 'Security', 'Critical', 'approved', '2026-11-19T13:00:00+02:00'],
    ['req-pls-2', 'pulsecare-intake', 'ITEM-2', 'Easy-to-read large text mode', 'Add a one-tap larger text button and high-contrast colors across every check-in screen.', 'UX / UI', 'High', 'pending_review', '2026-12-05T11:30:00+02:00'],
    ['req-vgd-1', 'vanguard-vault', 'ITEM-1', 'Tamper-proof document history', 'Automatically verify that uploaded audit files have not been altered.', 'Security', 'Critical', 'approved', '2026-10-01T10:00:00+02:00'],
  ];

  for (const [id, projectId, code, title, desc, cat, prio, status, updatedAt] of reqSeeds) {
    insertReq.run(id, projectId, code, title, desc, cat, prio, status, updatedAt, now);
    insertApproval.run(
      `apr-${id}`,
      projectId,
      'requirement',
      id,
      title,
      desc,
      status === 'pending_review' ? 'pending' : status,
      status === 'approved' ? updatedAt : null,
      now,
    );
  }

  // Tasks & Seeded Runs
  const insertTask = db.prepare(`
    INSERT INTO tasks (
      id, project_id, sprint_id, milestone_id, assigned_agent_id, title, description,
      acceptance_criteria, task_type, priority, status, attempts, max_attempts,
      result_summary, due_date, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 3, ?, ?, ?, ?)
  `);

  insertTask.run('tsk-mrd-1', 'meridian-treasury', 'sprint-mrd-6', 'ms-mrd-2', 'agent-backend-developer', 'Set up secure company sign-in and activity history', 'Implemented company sign-in lifecycle and audit log recording.', 'Users can sign in securely and events persist.', 'backend', 'High', 'completed', 'Completed sign-in module and verification tests.', '2026-11-14', now, now);
  insertTask.run('tsk-mrd-2', 'meridian-treasury', 'sprint-mrd-6', 'ms-mrd-3', 'agent-frontend-developer', 'Build currency switcher and daily balance cards', 'Built responsive USD/EUR/GBP/JPY balance cards with daily deltas.', 'All 4 currencies render accurately.', 'frontend', 'High', 'completed', 'UI cards and unit tests passing.', '2026-12-03', now, now);
  insertTask.run('tsk-mrd-3', 'meridian-treasury', 'sprint-mrd-6', 'ms-mrd-3', 'agent-backend-developer', 'Add two-person payment approval screen', 'Pending client sign-off on ITEM-3 threshold policy.', 'Two approvers required over threshold.', 'backend', 'Critical', 'pending', null, '2026-12-08', now, now);
  insertTask.run('tsk-mrd-4', 'meridian-treasury', 'sprint-mrd-6', 'ms-mrd-3', 'agent-qa-engineer', 'Double-check accounting spreadsheet columns', 'Verify exported CSV/JSON mappings match accounting schema.', '100% column match.', 'qa', 'Medium', 'pending', null, '2026-12-10', now, now);

  insertTask.run('tsk-nst-1', 'northstar-telemetry', 'sprint-nst-8', 'ms-nst-3', 'agent-qa-engineer', 'Test system stability under heavy busy-hour traffic', 'Verified 15k events/sec throughput and alert delivery times.', 'p99 under 500ms.', 'qa', 'High', 'completed', '184/184 checks passed with p99 410ms.', '2026-12-03', now, now);
  insertTask.run('tsk-nst-2', 'northstar-telemetry', 'sprint-nst-8', 'ms-nst-3', 'agent-devops-engineer', 'Prepare Final Quality Summary for your review', 'Packaged QA report and release candidate artifacts.', 'Files available for client review.', 'devops', 'High', 'completed', 'Release files packaged.', '2026-12-05', now, now);

  insertTask.run('tsk-pls-1', 'pulsecare-intake', 'sprint-pls-3', 'ms-pls-2', 'agent-ui-ux-designer', 'Finish patient signature & consent screen', 'Accessible signature pad and clear patient consent language.', 'Works on mobile and tablet.', 'ui_ux', 'High', 'completed', 'Interactive flow signed off.', '2026-12-02', now, now);
  insertTask.run('tsk-pls-2', 'pulsecare-intake', 'sprint-pls-3', 'ms-pls-2', 'agent-frontend-developer', 'Build camera photo capture for insurance cards', 'In progress for clinic tablet browsers.', 'Camera capture + upload fallback.', 'frontend', 'High', 'queued', null, '2026-12-09', now, now);

  // Seed 2 historical execution runs + usage records for analytics
  db.prepare(`
    INSERT INTO execution_runs (
      id, task_id, project_id, agent_id, worker_id, status, provider_used, model_used,
      input_payload_json, output_payload_json, tool_calls_json, started_at, finished_at
    ) VALUES (?, ?, ?, ?, ?, 'succeeded', ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'run-seed-1',
    'tsk-mrd-2',
    'meridian-treasury',
    'agent-frontend-developer',
    'seed-worker',
    defaultProvider,
    defaultProvider === 'mock' ? 'agency-mock-v1' : 'gpt-4o-mini',
    JSON.stringify({ taskId: 'tsk-mrd-2' }),
    JSON.stringify({ summary: 'Built currency switcher and daily balance cards.' }),
    JSON.stringify([{ tool: 'write_file', path: 'src/components/CurrencyBalanceCard.tsx' }]),
    '2026-12-03T10:00:00+02:00',
    '2026-12-03T10:01:12+02:00',
  );

  db.prepare(`
    INSERT INTO usage_records (
      id, project_id, agent_id, run_id, provider, model, prompt_tokens, completion_tokens, total_tokens, estimated_cost_usd, is_mock, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 1840, 920, 2760, 0.0008, ?, ?)
  `).run(
    'use-seed-1',
    'meridian-treasury',
    'agent-frontend-developer',
    'run-seed-1',
    defaultProvider,
    defaultProvider === 'mock' ? 'agency-mock-v1' : 'gpt-4o-mini',
    defaultProvider === 'mock' ? 1 : 0,
    '2026-12-03T10:01:12+02:00',
  );

  // Deliverables (with real files on disk!)
  const insertDel = db.prepare(`
    INSERT INTO deliverables (
      id, project_id, task_id, name, file_name, file_path, type, version,
      file_size_label, file_size_bytes, status, summary, submitted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const delSeeds: Array<[string, string, string | null, string, string, string, string, string, string, string]> = [
    ['del-mrd-1', 'meridian-treasury', 'tsk-mrd-2', 'Interactive Preview Version 1.4', 'meridian-treasury-preview-v1.4.txt', 'Staging Build', 'Version 1.4', 'pending_review', 'Your newest preview with updated currency cards, payment approval queue, and cleaner activity history.', '2026-12-05T19:00:00+02:00'],
    ['del-mrd-2', 'meridian-treasury', 'tsk-mrd-1', 'Team Roles & Permission Guide', 'meridian-team-permissions-v2.1.txt', 'Architecture Spec', 'Version 2.1', 'approved', 'Simple breakdown of what Viewers, Analysts, Controllers, and Executive Approvers can see and do.', '2026-11-22T15:30:00+02:00'],
    ['del-mrd-3', 'meridian-treasury', null, 'Visual Design & Screen Mockups', 'meridian-visual-design-v1.2.txt', 'UI/UX Prototype', 'Version 1.2', 'approved', 'Initial screen designs, color palette, tables, and payment confirmation windows.', '2026-10-27T17:10:00+02:00'],
    ['del-nst-1', 'northstar-telemetry', 'tsk-nst-1', 'Final Quality & Speed Check Summary', 'northstar-quality-summary-v3.0.txt', 'QA Verification Report', 'Version 3.0', 'pending_review', 'Every feature passed our pre-launch checks with fast response times even during peak shipping hours.', '2026-12-05T18:20:00+02:00'],
    ['del-nst-2', 'northstar-telemetry', 'tsk-nst-2', 'Ready-to-Launch Project Files', 'northstar-launch-files-v2.4.txt', 'Release Bundle', 'Version 2.4', 'pending_review', 'Complete launch-ready files and backup guide, prepared to go live once you approve.', '2026-12-05T18:45:00+02:00'],
    ['del-pls-1', 'pulsecare-intake', 'tsk-pls-1', 'Tablet & Phone Screen Design', 'pulsecare-screen-design-v1.1.txt', 'UI/UX Prototype', 'Version 1.1', 'approved', 'Clickable preview showing welcome screen, health questions, and insurance upload.', '2026-11-21T16:40:00+02:00'],
    ['del-vgd-1', 'vanguard-vault', null, 'User Guide & Handover Package', 'vanguard-handover-guide-v1.0.txt', 'API Documentation', 'Version 1.0', 'approved', 'Clear step-by-step instructions for team admins and external reviewers.', '2026-11-15T11:30:00+02:00'],
  ];

  for (const [id, projectId, taskId, name, fileName, type, version, status, summary, submittedAt] of delSeeds) {
    const fileInfo = writeDeliverableFile(
      storageRoot,
      projectId,
      fileName,
      `VEKTOR SOFTWARE AGENCY — PROJECT FILE\n====================================\nTitle: ${name}\nVersion: ${version}\nType: ${type}\nShared: ${submittedAt}\n\n${summary}\n`,
    );
    insertDel.run(
      id,
      projectId,
      taskId,
      name,
      fileName,
      fileInfo.filePath,
      type,
      version,
      fileInfo.sizeLabel,
      fileInfo.sizeBytes,
      status,
      summary,
      submittedAt,
    );
    insertApproval.run(
      `apr-${id}`,
      projectId,
      'deliverable',
      id,
      name,
      summary,
      status === 'pending_review' ? 'pending' : status,
      status === 'approved' ? submittedAt : null,
      submittedAt,
    );
  }

  // Revisions / Client Requests
  const insertRev = db.prepare(`
    INSERT INTO revisions (id, project_id, type, title, description, priority, affected_area, status, agency_note, submitted_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertRev.run('reqst-mrd-1', 'meridian-treasury', 'Minor Revision', 'Show currency letters next to symbols in spreadsheets', 'Our finance team asked for clear column names like "Amount (EUR)" in downloaded reports.', 'Medium', 'Report Downloads', 'scheduled', 'Planned for the next preview update.', '2026-12-03T11:20:00+02:00', now);
  insertRev.run('reqst-mrd-2', 'meridian-treasury', 'Bug Report', 'Date filter shifts by one day when switching offices', 'When switching from New York to Frankfurt, the chosen date range jumped back one day.', 'High', 'Payment Search', 'resolved', 'Fixed in Preview Version 1.4.', '2026-11-28T09:45:00+02:00', now);
  insertRev.run('reqst-nst-1', 'northstar-telemetry', 'Change Request', 'Allow 24-hour overlap when updating alert passwords', 'Keep old and new alert keys working for 24 hours so warehouse teams never miss a notice during updates.', 'Medium', 'Alert Connections', 'under_review', 'We can include this as a quick update right after launch.', '2026-12-04T15:10:00+02:00', now);
  insertRev.run('reqst-pls-1', 'pulsecare-intake', 'Change Request', 'Add Spanish and French buttons on the welcome screen', 'Clinic staff asked for an instant English / Spanish / French choice before check-in starts.', 'High', 'Welcome Screen', 'scheduled', 'Approved and scheduled for next week’s update.', '2026-12-01T14:20:00+02:00', now);

  // Project Updates
  const insertUpd = db.prepare(`
    INSERT INTO project_updates (id, project_id, title, summary, category, visible_to_client, created_at)
    VALUES (?, ?, ?, ?, ?, 1, ?)
  `);
  insertUpd.run('upd-mrd-1', 'meridian-treasury', 'Your newest preview (Version 1.4) is ready to check', 'Currency balance cards and faster payment filtering are ready. You can review and approve this version whenever you have a moment.', 'Deliverable', '2026-12-05T19:05:00+02:00');
  insertUpd.run('upd-mrd-2', 'meridian-treasury', 'We finished the currency summary screens', 'Most of this week’s work is complete. We also shared two short questions about payment approvals and accounting exports.', 'Update', '2026-12-04T16:00:00+02:00');
  insertUpd.run('upd-nst-1', 'northstar-telemetry', 'Your project passed all pre-launch checks', 'Everything tested cleanly with zero major issues. Approve the final summary and launch files whenever you are ready to go live.', 'Review', '2026-12-05T18:50:00+02:00');
  insertUpd.run('upd-pls-1', 'pulsecare-intake', 'Clinic test connection is working', 'We connected safely to your clinic’s test environment and started building the insurance card photo step.', 'Milestone', '2026-12-05T15:05:00+02:00');
  insertUpd.run('upd-vgd-1', 'vanguard-vault', 'Project launched smoothly', 'Everything has been running smoothly with zero issues since launch.', 'Milestone', '2026-11-16T12:00:00+02:00');

  // Conversations & Messages
  const insertConv = db.prepare(`
    INSERT INTO conversations (id, project_id, status, unread_client_count, unread_owner_count, last_message_preview, last_updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const insertMsg = db.prepare(`
    INSERT INTO messages (
      id, conversation_id, project_id, sender_type, sender_user_id, sender_name,
      kind, content, status, voice_duration_seconds, voice_mime_type, voice_waveform_json,
      voice_label, is_simulation, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertConv.run('conv-mrd', 'meridian-treasury', 'awaiting_client', 2, 0, 'Preview Version 1.4 is ready—could you confirm how the two-person payment rule should work?', '2026-12-05T21:40:00+02:00');
  insertMsg.run('msg-mrd-1', 'conv-mrd', 'meridian-treasury', 'agency', null, 'Your Business Analyst', 'text', 'Hi Elena — we finished the daily currency overview cards and made payment searching much faster ahead of Friday’s check-in.', 'read', null, null, null, null, 0, '2026-12-05T16:15:00+02:00');
  insertMsg.run('msg-mrd-2', 'conv-mrd', 'meridian-treasury', 'client', clientUserId, 'Elena Vance', 'text', 'Great news. Before we approve the two-person rule, does it check one payment at a time or the total spent in a day?', 'read', null, null, null, null, 0, '2026-12-05T17:02:00+02:00');
  insertMsg.run('msg-mrd-3', 'conv-mrd', 'meridian-treasury', 'agency', null, 'Your Business Analyst', 'voice', 'Voice note walking through the two approval options (0:18)', 'delivered', 18, 'audio/wav', JSON.stringify([28, 44, 65, 82, 54, 38, 70, 88, 62, 46, 75, 90, 58, 40, 68, 79, 52, 36, 60, 72, 48, 34, 42, 30]), 'Voice Note — Approval Options Summary', 1, '2026-12-05T19:22:00+02:00');
  insertMsg.run('msg-mrd-4', 'conv-mrd', 'meridian-treasury', 'agency', null, 'Your Business Analyst', 'text', 'Preview Version 1.4 is ready—could you confirm how the two-person payment rule should work and check the new preview when you have a moment?', 'delivered', null, null, null, null, 0, '2026-12-05T21:40:00+02:00');

  insertConv.run('conv-nst', 'northstar-telemetry', 'awaiting_client', 1, 0, 'All pre-launch checks passed. Once you approve the final files, we can lock in your Dec 15 launch.', '2026-12-05T20:15:00+02:00');
  insertMsg.run('msg-nst-1', 'conv-nst', 'northstar-telemetry', 'agency', null, 'Your Business Analyst', 'text', 'Hi Elena, we finished testing busy-hour truck updates and alerts arrive in under half a second.', 'read', null, null, null, null, 0, '2026-12-05T18:55:00+02:00');
  insertMsg.run('msg-nst-2', 'conv-nst', 'northstar-telemetry', 'agency', null, 'Your Business Analyst', 'text', 'All pre-launch checks passed. Once you approve the final files, we can lock in your Dec 15 launch.', 'delivered', null, null, null, null, 0, '2026-12-05T20:15:00+02:00');

  insertConv.run('conv-pls', 'pulsecare-intake', 'active', 0, 0, 'Confirmed—tablets will automatically clear the screen after 90 seconds of inactivity.', '2026-12-05T15:05:00+02:00');
  insertMsg.run('msg-pls-1', 'conv-pls', 'pulsecare-intake', 'client', clientUserId, 'Elena Vance', 'text', 'Please make sure lobby tablets clear any insurance card photos after 90 seconds if someone walks away.', 'read', null, null, null, null, 0, '2026-12-05T13:40:00+02:00');
  insertMsg.run('msg-pls-2', 'conv-pls', 'pulsecare-intake', 'agency', null, 'Your Business Analyst', 'text', 'Confirmed—tablets will automatically clear the screen after 90 seconds, and we also added the large-text option for your review.', 'read', null, null, null, null, 0, '2026-12-05T15:05:00+02:00');

  insertConv.run('conv-vgd', 'vanguard-vault', 'resolved', 0, 0, 'Your vault is live and running smoothly. Message us anytime if you want to add more features later.', '2026-11-16T12:00:00+02:00');
  insertMsg.run('msg-vgd-1', 'conv-vgd', 'vanguard-vault', 'agency', null, 'Your Business Analyst', 'text', 'Your vault is live and running smoothly. Message us anytime if you want to add more features later.', 'read', null, null, null, null, 0, '2026-11-16T12:00:00+02:00');

  // Notifications
  const insertNotif = db.prepare(`
    INSERT INTO notifications (id, user_id, project_id, title, description, target_route, severity, read_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertNotif.run('notif-1', clientUserId, 'meridian-treasury', 'New preview ready to review', 'Meridian Treasury Portal — Interactive Preview Version 1.4.', '/projects/meridian-treasury/approvals', 'action', null, '2026-12-05T19:05:00+02:00');
  insertNotif.run('notif-2', clientUserId, 'northstar-telemetry', 'Final approval needed before launch', 'Northstar Fleet Tracker — Quality summary & launch files are waiting for you.', '/projects/northstar-telemetry/approvals', 'alert', null, '2026-12-05T18:50:00+02:00');
  insertNotif.run('notif-3', clientUserId, 'meridian-treasury', 'New message from your analyst', 'Quick question about two-person payment approvals.', '/projects/meridian-treasury/conversation', 'info', null, '2026-12-05T21:40:00+02:00');
  insertNotif.run('notif-4', clientUserId, 'pulsecare-intake', 'Large-text option ready to check', 'PulseCare Patient Check-In — Easy-to-read mode added for your review.', '/projects/pulsecare-intake/approvals', 'info', '2026-12-05T12:00:00+02:00', '2026-12-05T11:30:00+02:00');

  // Initial Audit Event
  db.prepare(`
    INSERT INTO audit_events (id, actor_user_id, actor_role, action, resource_type, resource_id, metadata_json, created_at)
    VALUES (?, ?, 'system', 'system.seeded', 'database', 'initial', ?, ?)
  `).run('aud-seed-1', ownerId, JSON.stringify({ agents: PERMANENT_AGENTS.length, projects: projects.length }), now);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  ensureStorageDirectories();
  const db = getDb();
  runMigrations(db);
  seedDatabase(db);
  console.log('Database seeded successfully.');
  closeDb();
}
