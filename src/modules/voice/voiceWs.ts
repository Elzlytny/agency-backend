import type { Server as HttpServer } from 'node:http';
import { URL } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { env } from '../../config/env.js';
import { getDb } from '../../db/connection.js';
import { businessAnalystService } from '../agents/businessAnalystService.js';
import { authenticateToken, SESSION_COOKIE_NAME } from '../auth/authMiddleware.js';
import { llmGateway } from '../llm/llmGateway.js';

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    result[key] = val;
  }
  return result;
}

export function attachVoiceWebSocket(server: HttpServer): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    try {
      const reqUrl = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
      if (reqUrl.pathname !== '/ws/voice') {
        socket.destroy();
        return;
      }

      const cookies = parseCookies(request.headers.cookie);
      const token =
        cookies[SESSION_COOKIE_NAME] ||
        reqUrl.searchParams.get('token') ||
        '';

      const verified = token ? authenticateToken(token) : null;
      if (!verified) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      const projectId = reqUrl.searchParams.get('projectId') ?? '';
      const db = getDb();
      const project = db
        .prepare('SELECT id, client_id, name FROM projects WHERE id = ?')
        .get(projectId) as
        | { id: string; client_id: string; name: string }
        | undefined;

      if (!project) {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }

      if (
        verified.user.role === 'client' &&
        project.client_id !== verified.user.clientId
      ) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, { projectId, projectName: project.name });
      });
    } catch {
      socket.destroy();
    }
  });

  wss.on(
    'connection',
    (ws: WebSocket, meta: { projectId: string; projectName: string }) => {
      const hasLiveProvider =
        env.voiceProvider !== 'browser-simulation' &&
        (llmGateway.hasLiveCredentials('openai') ||
          llmGateway.hasLiveCredentials('gemini'));

      ws.send(
        JSON.stringify({
          type: 'session_ready',
          projectId: meta.projectId,
          projectName: meta.projectName,
          providerMode: hasLiveProvider ? env.voiceProvider : 'development-simulation',
          isSimulation: !hasLiveProvider,
          analystIdentity: 'Your Business Analyst',
          message: hasLiveProvider
            ? 'Live voice channel connected.'
            : 'Development voice simulation channel connected. Real-time voice provider credentials are not configured.',
        }),
      );

      let interrupted = false;

      ws.on('message', async (raw) => {
        try {
          const payload = JSON.parse(raw.toString()) as {
            type?: string;
            transcript?: string;
          };

          if (payload.type === 'interrupt') {
            interrupted = true;
            ws.send(JSON.stringify({ type: 'interrupted', ok: true }));
            return;
          }

          if (payload.type === 'audio_chunk') {
            ws.send(
              JSON.stringify({
                type: 'ack',
                status: 'listening',
              }),
            );
            return;
          }

          if (payload.type === 'speech_turn' && payload.transcript) {
            interrupted = false;
            const res = await businessAnalystService.respondToClientMessage(
              meta.projectId,
              payload.transcript,
            );
            if (!interrupted && ws.readyState === ws.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'analyst_response',
                  text: res.replyText,
                  isSimulation: !hasLiveProvider,
                  createdRequirementsCount: res.createdRequirementsCount,
                }),
              );
            }
          }
        } catch {
          if (ws.readyState === ws.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'error',
                error: 'Invalid voice session payload',
              }),
            );
          }
        }
      });
    },
  );

  return wss;
}
