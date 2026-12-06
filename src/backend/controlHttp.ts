import { z } from 'zod';
import type * as http from 'http';
import type { ChatMessage, ToolDefinition } from '../llm/types';
import { ProxyError, type ChatProxyFn } from '../llm/ControlChatProxy';
import { isJsonObject } from '../util/jsonInput';
import { errText } from './httpJson';
export { errText, readJson, sendJson, bearerTokenMatches } from './httpJson';

/** Small HTTP/serialization helpers for the control server (kept out of
 *  ControlServer.ts so the route/lifecycle logic stays within the file budget). */

export function sendText(res: http.ServerResponse, status: number, text: string): void {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text.endsWith('\n') ? text : `${text}\n`);
}

export function requireModel(body: Record<string, unknown>): string | null {
  const model = typeof body['model'] === 'string' ? body['model'].trim() : '';
  return model || null;
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function toOpenAiBase(baseUrl: string): string {
  const u = baseUrl.replace(/\/+$/, '');
  return /\/v1$/.test(u) ? u : `${u}/v1`;
}

/** Upper bound for POST /chat bodies — worker prompts carry large context. */
export const CHAT_BODY_BYTES = 1024 * 1024;

interface ParsedChatRequest {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  reasoning_effort?: 'xhigh' | 'high' | 'medium' | 'low' | 'none';
  stop?: string | string[];
  tools?: ToolDefinition[];
}

const REASONING_EFFORTS = ['xhigh', 'high', 'medium', 'low', 'none'] as const;

/** Chat bodies cross an HTTP boundary, so the message array is validated by a
 *  schema rather than asserted: every entry must be an object with a known
 *  `role`, and `content` — when the client leaves it out, `null`, the wire
 *  convention for a tool-call-only turn — must be a string, an array of parts,
 *  or null. Every other key is forwarded untouched, which is also what lets the
 *  parsed value reach `ChatMessage[]` without an assertion. */
const chatMessagesSchema = z.array(
  z
    .object({
      role: z.enum(['system', 'user', 'assistant', 'tool']),
      content: z.union([z.string(), z.array(z.any()), z.null()]).default(null),
    })
    .catchall(z.any()),
);

/** Minimal structural check — tools must be function-typed with a name, never a
 *  free-form blob (CLAUDE.md hard stop). Unknown-shaped entries reject the body. */
function isToolDefinitionArray(value: unknown): value is ToolDefinition[] {
  if (!Array.isArray(value)) return false;
  return value.every((entry: unknown) => {
    if (!isJsonObject(entry) || entry['type'] !== 'function') return false;
    const fn = entry['function'];
    return isJsonObject(fn) && typeof fn['name'] === 'string';
  });
}

/** Validate a POST /chat body. Returns the parsed request or an error string
 *  (caller maps to 400). Strict — unknown fields are ignored, never blobbed. */
function parseChatRequest(body: Record<string, unknown>): ParsedChatRequest | string {
  const model = requireModel(body);
  if (!model) return 'model is required';
  const messages = body['messages'];
  if (!Array.isArray(messages) || messages.length === 0) {
    return 'messages must be a non-empty array';
  }
  const parsedMessages = chatMessagesSchema.safeParse(messages);
  if (!parsedMessages.success) return 'messages must be objects with role and content';
  const out: ParsedChatRequest = { model, messages: parsedMessages.data };
  for (const k of ['temperature', 'top_p', 'max_tokens'] as const) {
    if (typeof body[k] === 'number') out[k] = body[k];
  }
  const effort = REASONING_EFFORTS.find((allowed) => allowed === body['reasoning_effort']);
  if (effort !== undefined) out.reasoning_effort = effort;
  const stop = body['stop'];
  if (
    typeof stop === 'string' ||
    (Array.isArray(stop) && stop.every((s) => typeof s === 'string'))
  ) {
    out.stop = stop;
  }
  const tools = body['tools'];
  if (tools !== undefined) {
    if (!isToolDefinitionArray(tools)) return 'tools must be an array of function tool definitions';
    out.tools = tools;
  }
  return out;
}

/** Run a POST /chat body through the proxy, mapping every outcome to an HTTP
 *  status. Kept here so ControlServer.ts stays within its file-size budget. */
export async function handleChat(
  proxy: ChatProxyFn | undefined,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!proxy) return { status: 501, body: { error: 'chat proxy not configured' } };
  const parsed = parseChatRequest(body);
  if (typeof parsed === 'string') return { status: 400, body: { error: parsed } };
  try {
    const out = await proxy(parsed);
    // OpenAI-compatible response shape so Relay reuses its `postChat` parsing
    // (choices[0].message.tool_calls) verbatim for cloud agentic workers.
    return {
      status: 200,
      body: {
        model: parsed.model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: out.content,
              reasoning: out.reasoning,
              ...(out.toolCalls ? { tool_calls: out.toolCalls } : {}),
            },
            finish_reason: out.finishReason,
          },
        ],
      },
    };
  } catch (err) {
    if (err instanceof ProxyError) return { status: err.status, body: { error: err.message } };
    return { status: 502, body: { error: errText(err) } };
  }
}
