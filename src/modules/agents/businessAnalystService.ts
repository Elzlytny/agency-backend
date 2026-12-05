import { v4 as uuid } from 'uuid';
import { getDb } from '../../db/connection.js';
import { llmGateway, type LLMProviderName } from '../llm/llmGateway.js';
import { notifyProjectClient } from '../notifications/notificationService.js';

interface DraftRequirement {
  title: string;
  description: string;
  category:
    | 'Core Feature'
    | 'Security'
    | 'Integration'
    | 'UX / UI'
    | 'Performance';
  priority: 'Critical' | 'High' | 'Medium' | 'Low';
}

function deriveStructuredRequirementsFromIdea(
  projectName: string,
  ideaText: string,
): DraftRequirement[] {
  const lower = ideaText.toLowerCase();
  const list: DraftRequirement[] = [
    {
      title: `Main workspace for ${projectName}`,
      description: `Easy-to-use home screen tailored to: ${ideaText.slice(0, 180)}`,
      category: 'Core Feature',
      priority: 'High',
    },
    {
      title: 'Private user sign-in and account safety',
      description:
        'Secure account registration, sign-in, and protected access so only authorized users see private data.',
      category: 'Security',
      priority: 'Critical',
    },
  ];

  if (/mobile|phone|tablet|responsive|clean|modern|design/.test(lower)) {
    list.push({
      title: 'Mobile-friendly clean layout',
      description:
        'Responsive design that works smoothly on phones, tablets, and desktop screens.',
      category: 'UX / UI',
      priority: 'High',
    });
  }

  if (/export|report|email|payment|calendar|notify|notification|alert/.test(lower)) {
    list.push({
      title: 'Reports, alerts, or external connections',
      description:
        'Automated notifications and clean summaries matching the workflows you described.',
      category: 'Integration',
      priority: 'Medium',
    });
  }

  return list;
}

export const businessAnalystService = {
  async respondToClientMessage(
    projectId: string,
    clientMessage: string,
  ): Promise<{ replyText: string; createdRequirementsCount: number }> {
    const db = getDb();
    const project = db
      .prepare('SELECT id, name, short_description, status FROM projects WHERE id = ?')
      .get(projectId) as
      | { id: string; name: string; short_description: string; status: string }
      | undefined;

    if (!project) {
      throw new Error(`Project ${projectId} not found`);
    }

    const existingReqCount = (
      db
        .prepare('SELECT COUNT(*) AS cnt FROM requirements WHERE project_id = ?')
        .get(projectId) as { cnt: number }
    ).cnt;

    const agentCfg = db
      .prepare(
        `
        SELECT a.system_prompt, c.provider, c.model_id, c.temperature
        FROM agents a JOIN agent_configs c ON c.agent_id = a.id
        WHERE a.id = 'agent-business-analyst'
      `,
      )
      .get() as
      | {
          system_prompt: string;
          provider: LLMProviderName;
          model_id: string;
          temperature: number;
        }
      | undefined;

    const history = db
      .prepare(
        `SELECT sender_type, content FROM messages WHERE project_id = ? ORDER BY created_at DESC LIMIT 6`,
      )
      .all(projectId) as Array<{ sender_type: string; content: string }>;

    const shouldDraftRequirements =
      existingReqCount === 0 &&
      (clientMessage.trim().length >= 18 || history.length >= 2);

    let replyText = '';
    let drafted: DraftRequirement[] = [];

    const provider = agentCfg?.provider ?? 'mock';
    const hasLive =
      provider !== 'mock' && llmGateway.hasLiveCredentials(provider);

    if (hasLive && agentCfg) {
      const prompt = shouldDraftRequirements
        ? [
            `Project: ${project.name} (${project.short_description})`,
            `Client message: "${clientMessage}"`,
            `Respond warmly in plain non-technical language, summarize what you understood, and return JSON with keys: "reply" (string) and "requirements" (array of {title, description, category one of ['Core Feature','Security','Integration','UX / UI','Performance'], priority one of ['Critical','High','Medium','Low']}).`,
          ].join('\n')
        : [
            `Project: ${project.name} (${project.short_description})`,
            `Client message: "${clientMessage}"`,
            `Respond warmly in plain non-technical language. Ask 1-2 short clarifying questions if anything is unclear, and return JSON with key "reply" (string).`,
          ].join('\n');

      try {
        const res = await llmGateway.generate({
          provider,
          model: agentCfg.model_id,
          temperature: agentCfg.temperature,
          jsonMode: true,
          projectId,
          agentId: 'agent-business-analyst',
          messages: [
            { role: 'system', content: agentCfg.system_prompt },
            { role: 'user', content: prompt },
          ],
        });
        const parsed = JSON.parse(res.content) as {
          reply?: string;
          requirements?: DraftRequirement[];
        };
        replyText = parsed.reply ?? res.content;
        if (shouldDraftRequirements && Array.isArray(parsed.requirements)) {
          drafted = parsed.requirements;
        }
      } catch {
        // Fallback to clean deterministic BA response if JSON parsing fails
      }
    }

    if (!replyText) {
      if (shouldDraftRequirements) {
        drafted = deriveStructuredRequirementsFromIdea(
          project.name,
          `${project.short_description} ${clientMessage}`,
        );
        replyText = `Thank you for sharing those details! Based on what you described for ${project.name}, I put together a clear summary of what we’ll build for you (${drafted.length} items). Please take a moment to review and approve it in "Needs Your Approval" so our team can get started.`;

        await llmGateway.generate({
          provider: 'mock',
          model: 'agency-mock-v1',
          projectId,
          agentId: 'agent-business-analyst',
          messages: [{ role: 'user', content: clientMessage }],
          mockHandler: () => ({
            content: replyText,
            toolCalls: [],
            providerUsed: 'mock',
            modelUsed: 'agency-mock-v1',
            promptTokens: 320,
            completionTokens: 160,
            totalTokens: 480,
            estimatedCostUsd: 0,
            isMock: true,
          }),
        });
      } else {
        replyText = `Thanks for your message! I’ve noted that for ${project.name}. Could you tell me if there’s a target date you have in mind or any must-have screen you’d like us to prioritize first?`;

        await llmGateway.generate({
          provider: 'mock',
          model: 'agency-mock-v1',
          projectId,
          agentId: 'agent-business-analyst',
          messages: [{ role: 'user', content: clientMessage }],
          mockHandler: () => ({
            content: replyText,
            toolCalls: [],
            providerUsed: 'mock',
            modelUsed: 'agency-mock-v1',
            promptTokens: 180,
            completionTokens: 90,
            totalTokens: 270,
            estimatedCostUsd: 0,
            isMock: true,
          }),
        });
      }
    }

    const now = new Date().toISOString();

    db.transaction(() => {
      if (drafted.length > 0) {
        const insertReq = db.prepare(`
          INSERT INTO requirements (
            id, project_id, code, title, description, category, priority, status, updated_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending_review', ?, ?)
        `);
        const insertApr = db.prepare(`
          INSERT INTO approvals (
            id, project_id, target_type, target_id, title, description, status, created_at
          ) VALUES (?, ?, 'requirement', ?, ?, ?, 'pending', ?)
        `);

        drafted.forEach((reqItem, idx) => {
          const reqId = `req-${uuid()}`;
          insertReq.run(
            reqId,
            projectId,
            `ITEM-${idx + 1}`,
            reqItem.title,
            reqItem.description,
            reqItem.category,
            reqItem.priority,
            now,
            now,
          );
          insertApr.run(
            `apr-${reqId}`,
            projectId,
            reqId,
            reqItem.title,
            reqItem.description,
            now,
          );
        });

        db.prepare(`
          UPDATE projects
          SET status = 'requirements_review',
              current_phase = 'Waiting for Your Plan Approval',
              next_client_action = 'Please review the proposed plan and approve it so we can start building.',
              last_activity_at = ?,
              updated_at = ?
          WHERE id = ?
        `).run(now, now, projectId);
      }

      const conv = db
        .prepare('SELECT id FROM conversations WHERE project_id = ?')
        .get(projectId) as { id: string } | undefined;

      if (conv) {
        db.prepare(`
          INSERT INTO messages (
            id, conversation_id, project_id, sender_type, sender_name, kind, content, status, created_at
          ) VALUES (?, ?, ?, 'agency', 'Your Business Analyst', 'text', ?, 'delivered', ?)
        `).run(`msg-${uuid()}`, conv.id, projectId, replyText, now);

        db.prepare(`
          UPDATE conversations
          SET status = ?,
              unread_client_count = unread_client_count + 1,
              last_message_preview = ?,
              last_updated_at = ?
          WHERE id = ?
        `).run(
          drafted.length > 0 ? 'awaiting_client' : 'active',
          replyText,
          now,
          conv.id,
        );
      }
    })();

    if (drafted.length > 0) {
      notifyProjectClient(projectId, {
        title: 'Your project plan is ready to review',
        description: `We prepared ${drafted.length} items for ${project.name}. Approve them to start building.`,
        targetRoute: `/projects/${projectId}/approvals`,
        severity: 'action',
      });
    }

    return {
      replyText,
      createdRequirementsCount: drafted.length,
    };
  },
};
