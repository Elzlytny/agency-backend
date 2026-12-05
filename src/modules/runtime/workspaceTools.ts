import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { v4 as uuid } from 'uuid';
import { env } from '../../config/env.js';
import { getDb } from '../../db/connection.js';
import type { AgentToolName } from '../agents/workforceDefinitions.js';
import { recordAuditEvent } from '../audit/auditService.js';
import { notifyProjectClient } from '../notifications/notificationService.js';

const execFileAsync = promisify(execFile);

const ALLOWED_COMMAND_BINARIES = new Set(['node', 'npm', 'npx', 'python3']);

export interface ToolContext {
  projectId: string;
  agentId: string;
  agentSlug: string;
  taskId?: string;
  workspaceRoot: string;
  allowedTools: AgentToolName[];
}

export interface ToolExecutionRecord {
  tool: string;
  arguments: Record<string, unknown>;
  ok: boolean;
  outputPreview: string;
}

export function resolveSafeWorkspacePath(
  workspaceRoot: string,
  relativePath: string,
): string {
  if (!relativePath || relativePath.includes('\0')) {
    throw new Error('Invalid file path.');
  }
  if (path.isAbsolute(relativePath)) {
    throw new Error('Absolute paths are not permitted inside project workspaces.');
  }
  const rootResolved = path.resolve(workspaceRoot);
  const targetResolved = path.resolve(rootResolved, relativePath);
  if (
    targetResolved !== rootResolved &&
    !targetResolved.startsWith(rootResolved + path.sep)
  ) {
    throw new Error('Path traversal outside isolated project workspace is blocked.');
  }
  return targetResolved;
}

function listFilesRecursive(dir: string, root: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full);
    if (entry.isDirectory()) {
      listFilesRecursive(full, root, out);
    } else {
      out.push(rel);
    }
  }
}

export async function executeAgentTool(
  ctx: ToolContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; result: unknown }> {
  if (!ctx.allowedTools.includes(toolName as AgentToolName)) {
    recordAuditEvent({
      actorRole: 'agent',
      action: 'security.tool_permission_denied',
      resourceType: 'tool',
      resourceId: toolName,
      projectId: ctx.projectId,
      metadata: { agentId: ctx.agentId, agentSlug: ctx.agentSlug },
    });
    return {
      ok: false,
      result: {
        error: `Tool "${toolName}" is not permitted for agent role ${ctx.agentSlug}.`,
      },
    };
  }

  fs.mkdirSync(ctx.workspaceRoot, { recursive: true });

  switch (toolName) {
    case 'list_files': {
      const subDir = typeof args.dir === 'string' ? args.dir : '.';
      const target =
        subDir === '.'
          ? path.resolve(ctx.workspaceRoot)
          : resolveSafeWorkspacePath(ctx.workspaceRoot, subDir);
      const files: string[] = [];
      listFilesRecursive(target, path.resolve(ctx.workspaceRoot), files);
      return { ok: true, result: { files } };
    }

    case 'read_file': {
      const rel = String(args.path ?? '');
      const full = resolveSafeWorkspacePath(ctx.workspaceRoot, rel);
      if (!fs.existsSync(full)) {
        return { ok: false, result: { error: `File not found: ${rel}` } };
      }
      const content = fs.readFileSync(full, 'utf8');
      return { ok: true, result: { path: rel, content: content.slice(0, 24000) } };
    }

    case 'write_file': {
      const rel = String(args.path ?? '');
      const content = String(args.content ?? '');
      const full = resolveSafeWorkspacePath(ctx.workspaceRoot, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
      return {
        ok: true,
        result: { path: rel, bytesWritten: Buffer.byteLength(content, 'utf8') },
      };
    }

    case 'patch_file': {
      const rel = String(args.path ?? '');
      const target = String(args.target ?? '');
      const replacement = String(args.replacement ?? '');
      const full = resolveSafeWorkspacePath(ctx.workspaceRoot, rel);
      if (!fs.existsSync(full)) {
        return { ok: false, result: { error: `File not found: ${rel}` } };
      }
      const existing = fs.readFileSync(full, 'utf8');
      if (!existing.includes(target)) {
        return {
          ok: false,
          result: { error: `Target snippet not found in ${rel}` },
        };
      }
      fs.writeFileSync(full, existing.replace(target, replacement), 'utf8');
      return { ok: true, result: { path: rel, patched: true } };
    }

    case 'search_files': {
      const query = String(args.query ?? '').toLowerCase();
      const files: string[] = [];
      listFilesRecursive(
        path.resolve(ctx.workspaceRoot),
        path.resolve(ctx.workspaceRoot),
        files,
      );
      const matches: Array<{ path: string; line: number; text: string }> = [];
      for (const rel of files) {
        const content = fs.readFileSync(
          path.join(ctx.workspaceRoot, rel),
          'utf8',
        );
        const lines = content.split('\n');
        lines.forEach((line, idx) => {
          if (line.toLowerCase().includes(query) && matches.length < 40) {
            matches.push({ path: rel, line: idx + 1, text: line.trim() });
          }
        });
      }
      return { ok: true, result: { matches } };
    }

    case 'run_command': {
      const bin = String(args.command ?? '');
      const cmdArgs = Array.isArray(args.args)
        ? args.args.map((a) => String(a))
        : [];
      if (!ALLOWED_COMMAND_BINARIES.has(bin)) {
        recordAuditEvent({
          actorRole: 'agent',
          action: 'security.blocked_command',
          resourceType: 'command',
          resourceId: bin,
          projectId: ctx.projectId,
          metadata: { args: cmdArgs },
        });
        return {
          ok: false,
          result: { error: `Command "${bin}" is not in the approved allowlist.` },
        };
      }
      // Block suspicious flags like -e eval for arbitrary host inspection if needed, allow normal test runners
      try {
        const { stdout, stderr } = await execFileAsync(bin, cmdArgs, {
          cwd: ctx.workspaceRoot,
          timeout: 15000,
          maxBuffer: 512 * 1024,
          env: {
            PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
            NODE_ENV: 'test',
            HOME: ctx.workspaceRoot,
          },
        });
        return {
          ok: true,
          result: {
            exitCode: 0,
            stdout: stdout.slice(0, 6000),
            stderr: stderr.slice(0, 2000),
          },
        };
      } catch (err) {
        const execErr = err as {
          code?: number;
          stdout?: string;
          stderr?: string;
          message?: string;
        };
        return {
          ok: false,
          result: {
            exitCode: execErr.code ?? 1,
            stdout: (execErr.stdout ?? '').slice(0, 4000),
            stderr: (execErr.stderr ?? execErr.message ?? '').slice(0, 2000),
          },
        };
      }
    }

    case 'create_deliverable': {
      const name = String(args.name ?? 'Project File');
      const fileName = path.basename(
        String(args.fileName ?? `deliverable-${Date.now()}.txt`),
      );
      const type = String(args.type ?? 'Staging Build');
      const version = String(args.version ?? 'Version 1.0');
      const summary = String(args.summary ?? 'Prepared by agency team.');
      const content = String(args.content ?? summary);
      const needsApproval = args.requiresClientApproval !== false;

      const delivDir = path.join(env.storageRoot, 'deliverables', ctx.projectId);
      fs.mkdirSync(delivDir, { recursive: true });
      const filePath = path.join(delivDir, fileName);
      fs.writeFileSync(filePath, content, 'utf8');
      const sizeBytes = Buffer.byteLength(content, 'utf8');
      const sizeLabel =
        sizeBytes > 1024
          ? `${(sizeBytes / 1024).toFixed(1)} KB`
          : `${sizeBytes} B`;

      const db = getDb();
      const delivId = `del-${uuid()}`;
      const now = new Date().toISOString();
      const status = needsApproval ? 'pending_review' : 'approved';

      db.prepare(`
        INSERT INTO deliverables (
          id, project_id, task_id, name, file_name, file_path, type, version,
          file_size_label, file_size_bytes, status, summary, submitted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        delivId,
        ctx.projectId,
        ctx.taskId ?? null,
        name,
        fileName,
        filePath,
        type,
        version,
        sizeLabel,
        sizeBytes,
        status,
        summary,
        now,
      );

      if (needsApproval) {
        db.prepare(`
          INSERT INTO approvals (
            id, project_id, target_type, target_id, title, description, status, created_at
          ) VALUES (?, ?, 'deliverable', ?, ?, ?, 'pending', ?)
        `).run(`apr-${delivId}`, ctx.projectId, delivId, name, summary, now);

        notifyProjectClient(ctx.projectId, {
          title: 'New file ready for your review',
          description: `${name} (${version}) is ready to review and approve.`,
          targetRoute: `/projects/${ctx.projectId}/approvals`,
          severity: 'action',
        });
      }

      return { ok: true, result: { deliverableId: delivId, fileName, sizeLabel } };
    }

    case 'record_qa_result': {
      const passed = Boolean(args.passed);
      const summary = String(args.summary ?? '');
      const checks = Array.isArray(args.checks) ? args.checks : [];
      return {
        ok: passed,
        result: { passed, summary, checks },
      };
    }

    default:
      return { ok: false, result: { error: `Unknown tool: ${toolName}` } };
  }
}
