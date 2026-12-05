import { v4 as uuid } from 'uuid';
import { env } from '../../config/env.js';
import { getDb } from '../../db/connection.js';
import { decryptSecret } from '../../utils/crypto.js';
import { MODEL_CATALOG } from '../agents/workforceDefinitions.js';

export type LLMProviderName = 'openai' | 'gemini' | 'mock';

export interface LLMToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}

export interface LLMGenerateRequest {
  provider: LLMProviderName;
  model: string;
  messages: LLMMessage[];
  temperature?: number;
  maxTokens?: number;
  tools?: LLMToolDefinition[];
  jsonMode?: boolean;
  projectId?: string;
  agentId?: string;
  runId?: string;
  mockHandler?: (messages: LLMMessage[]) => LLMGenerateResponse;
}

export interface LLMGenerateResponse {
  content: string;
  toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  providerUsed: LLMProviderName;
  modelUsed: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  isMock: boolean;
}

function getModelCapabilities(provider: LLMProviderName, model: string) {
  const list = MODEL_CATALOG[provider] as ReadonlyArray<{
    id: string;
    supportsTools: boolean;
    supportsJson: boolean;
    inputPer1M: number;
    outputPer1M: number;
  }>;
  return (
    list.find((m) => m.id === model) ??
    list[0] ?? {
      id: model,
      supportsTools: true,
      supportsJson: true,
      inputPer1M: 0,
      outputPer1M: 0,
    }
  );
}

function calculateCostUsd(
  provider: LLMProviderName,
  model: string,
  promptTokens: number,
  completionTokens: number,
): number {
  const caps = getModelCapabilities(provider, model);
  const cost =
    (promptTokens / 1_000_000) * caps.inputPer1M +
    (completionTokens / 1_000_000) * caps.outputPer1M;
  return Number(cost.toFixed(6));
}

function getProviderApiKey(provider: 'openai' | 'gemini'): string {
  const db = getDb();
  const row = db
    .prepare(
      'SELECT encrypted_api_key, enabled FROM provider_configs WHERE provider = ?',
    )
    .get(provider) as
    | { encrypted_api_key: string; enabled: number }
    | undefined;

  if (row && row.enabled === 1 && row.encrypted_api_key) {
    const decrypted = decryptSecret(row.encrypted_api_key);
    if (decrypted) return decrypted;
  }

  return provider === 'openai' ? env.openAiApiKey : env.geminiApiKey;
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  attempts = 3,
): Promise<Response> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i += 1) {
    try {
      const response = await fetch(url, init);
      if (response.status === 429 || response.status >= 500) {
        if (i < attempts - 1) {
          await new Promise((r) => setTimeout(r, 400 * (i + 1)));
          continue;
        }
      }
      return response;
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) {
        await new Promise((r) => setTimeout(r, 400 * (i + 1)));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('LLM request failed');
}

async function callOpenAI(
  req: LLMGenerateRequest,
  apiKey: string,
): Promise<LLMGenerateResponse> {
  const caps = getModelCapabilities('openai', req.model);
  const useTools = Boolean(req.tools?.length) && caps.supportsTools;

  const openAiMessages = req.messages.map((m) => {
    if (m.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: m.toolCallId ?? 'call_1',
        content: m.content,
      };
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments),
          },
        })),
      };
    }
    return { role: m.role, content: m.content };
  });

  const body: Record<string, unknown> = {
    model: req.model,
    messages: openAiMessages,
    temperature: req.temperature ?? 0.2,
    max_tokens: req.maxTokens ?? 2048,
  };

  if (useTools && req.tools) {
    body.tools = req.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }

  if (req.jsonMode && caps.supportsJson && !useTools) {
    body.response_format = { type: 'json_object' };
  }

  const resp = await fetchWithRetry(
    'https://api.openai.com/v1/chat/completions',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
    },
  );

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`OpenAI API error (${resp.status}): ${text.slice(0, 240)}`);
  }

  const data = (await resp.json()) as {
    choices?: Array<{
      message?: {
        content?: string | null;
        tool_calls?: Array<{
          id: string;
          function: { name: string; arguments: string };
        }>;
      };
    }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
    };
  };

  const choice = data.choices?.[0]?.message;
  const toolCalls = (choice?.tool_calls ?? []).map((tc) => {
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(tc.function.arguments || '{}') as Record<
        string,
        unknown
      >;
    } catch {
      args = {};
    }
    return { id: tc.id, name: tc.function.name, arguments: args };
  });

  const promptTokens = data.usage?.prompt_tokens ?? 0;
  const completionTokens = data.usage?.completion_tokens ?? 0;
  const totalTokens =
    data.usage?.total_tokens ?? promptTokens + completionTokens;

  return {
    content: choice?.content ?? '',
    toolCalls,
    providerUsed: 'openai',
    modelUsed: req.model,
    promptTokens,
    completionTokens,
    totalTokens,
    estimatedCostUsd: calculateCostUsd(
      'openai',
      req.model,
      promptTokens,
      completionTokens,
    ),
    isMock: false,
  };
}

async function callGemini(
  req: LLMGenerateRequest,
  apiKey: string,
): Promise<LLMGenerateResponse> {
  const caps = getModelCapabilities('gemini', req.model);
  const useTools = Boolean(req.tools?.length) && caps.supportsTools;

  const systemParts = req.messages
    .filter((m) => m.role === 'system')
    .map((m) => ({ text: m.content }));

  const contents = req.messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));

  const body: Record<string, unknown> = {
    contents,
    generationConfig: {
      temperature: req.temperature ?? 0.2,
      maxOutputTokens: req.maxTokens ?? 2048,
      ...(req.jsonMode && caps.supportsJson && !useTools
        ? { responseMimeType: 'application/json' }
        : {}),
    },
  };

  if (systemParts.length > 0) {
    body.systemInstruction = { parts: systemParts };
  }

  if (useTools && req.tools) {
    body.tools = [
      {
        functionDeclarations: req.tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      },
    ];
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(req.model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const resp = await fetchWithRetry(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Gemini API error (${resp.status}): ${text.slice(0, 240)}`);
  }

  const data = (await resp.json()) as {
    candidates?: Array<{
      content?: {
        parts?: Array<{
          text?: string;
          functionCall?: { name: string; args?: Record<string, unknown> };
        }>;
      };
    }>;
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      totalTokenCount?: number;
    };
  };

  const parts = data.candidates?.[0]?.content?.parts ?? [];
  const textParts = parts
    .map((p) => p.text ?? '')
    .filter(Boolean)
    .join('\n');
  const toolCalls = parts
    .filter((p) => Boolean(p.functionCall))
    .map((p, idx) => ({
      id: `gem_call_${idx}_${Date.now()}`,
      name: p.functionCall!.name,
      arguments: p.functionCall!.args ?? {},
    }));

  const promptTokens = data.usageMetadata?.promptTokenCount ?? 0;
  const completionTokens = data.usageMetadata?.candidatesTokenCount ?? 0;
  const totalTokens =
    data.usageMetadata?.totalTokenCount ?? promptTokens + completionTokens;

  return {
    content: textParts,
    toolCalls,
    providerUsed: 'gemini',
    modelUsed: req.model,
    promptTokens,
    completionTokens,
    totalTokens,
    estimatedCostUsd: calculateCostUsd(
      'gemini',
      req.model,
      promptTokens,
      completionTokens,
    ),
    isMock: false,
  };
}

function recordUsage(
  req: LLMGenerateRequest,
  res: LLMGenerateResponse,
): void {
  try {
    const db = getDb();
    db.prepare(`
      INSERT INTO usage_records (
        id, project_id, agent_id, run_id, provider, model,
        prompt_tokens, completion_tokens, total_tokens, estimated_cost_usd, is_mock, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      `use-${uuid()}`,
      req.projectId ?? null,
      req.agentId ?? null,
      req.runId ?? null,
      res.providerUsed,
      res.modelUsed,
      res.promptTokens,
      res.completionTokens,
      res.totalTokens,
      res.estimatedCostUsd,
      res.isMock ? 1 : 0,
      new Date().toISOString(),
    );
  } catch {
    // Usage recording must never break runtime execution
  }
}

export const llmGateway = {
  async generate(req: LLMGenerateRequest): Promise<LLMGenerateResponse> {
    let result: LLMGenerateResponse;

    if (req.provider === 'openai') {
      const key = getProviderApiKey('openai');
      if (key) {
        result = await callOpenAI(req, key);
      } else if (req.mockHandler) {
        result = req.mockHandler(req.messages);
      } else {
        throw new Error('OpenAI API key is not configured.');
      }
    } else if (req.provider === 'gemini') {
      const key = getProviderApiKey('gemini');
      if (key) {
        result = await callGemini(req, key);
      } else if (req.mockHandler) {
        result = req.mockHandler(req.messages);
      } else {
        throw new Error('Gemini API key is not configured.');
      }
    } else {
      if (req.mockHandler) {
        result = req.mockHandler(req.messages);
      } else {
        const promptLen = req.messages.reduce(
          (acc, m) => acc + Math.ceil(m.content.length / 4),
          0,
        );
        result = {
          content: 'Completed task in local mock execution mode.',
          toolCalls: [],
          providerUsed: 'mock',
          modelUsed: 'agency-mock-v1',
          promptTokens: promptLen,
          completionTokens: 48,
          totalTokens: promptLen + 48,
          estimatedCostUsd: 0,
          isMock: true,
        };
      }
    }

    recordUsage(req, result);
    return result;
  },

  hasLiveCredentials(provider: 'openai' | 'gemini'): boolean {
    return Boolean(getProviderApiKey(provider));
  },
};
