export type Role = 'system' | 'user' | 'assistant' | 'tool';
import type { AgentSenderMetadata } from '../agentMesh/links/chatAgentLinks';
import type { MidTurnTellOrigin } from '../agent/MidTurnInbox';

interface ContentPartText {
  type: 'text';
  text: string;
}
interface ContentPartImage {
  type: 'image_url';
  image_url: { url: string };
}
export type ContentPart = ContentPartText | ContentPartImage;

/** A file a prompt carried, stored on disk by `ChatAttachmentStore`. */
export interface ChatAttachmentRef {
  name: string;
  mediaType: string;
  bytes: number;
  /** POSIX-joined `<conversationId>/<file>`, relative to the store root. */
  relativePath: string;
}

export interface ChatMessage {
  /** Display/session metadata only; never serialized into a provider request. */
  nextSuggestion?: string;
  role: Role;
  /** Host-stamped creation time in epoch milliseconds for visible chat messages. */
  createdAt?: number;
  /** May be null on assistant messages that carry tool_calls without text. */
  content: string | ContentPart[] | null;
  /**
   * Reasoning/thinking text shown in the sidebar. Not sent back to the model
   * except as `reasoning_content` under `preserve_thinking` (see preserveThinking.ts).
   */
  reasoning?: string;
  /**
   * Wire-only copy of `reasoning`, set on a model-facing copy for the current
   * task's assistant turns when `preservesThinking(model)` is true.
   * Never set on the stored transcript.
   */
  reasoning_content?: string;
  /**
   * How long the reasoning stream ran, and how long a tool call took. Measured
   * by the host, which is the only side that sees both ends: the webview's own
   * stamps are live-only and are erased the moment a session sync rebuilds the
   * transcript from disk.
   */
  reasoningMs?: number;
  toolMs?: number;
  /**
   * Wall-clock time a tool result was produced, epoch ms. Set once at creation
   * so the model-facing clock stamp derived from it never changes under the KV
   * cache -- see `stampToolResultClocks`.
   */
  stampedAt?: number;
  /**
   * Files this user turn carried, as on-disk references (see
   * `ChatAttachmentStore`). Forge-only, like `reasoning`: no provider
   * serializer reads it, and it holds no bytes, so it is safe to persist.
   */
  attachments?: ChatAttachmentRef[];
  tool_call_id?: string;
  name?: string;
  tool_calls?: ToolCall[];
  /** Retained for model context and persistence, but not rendered in the sidebar. */
  internal?: boolean;
  /** A user message delivered at a tool-round gap, labelled only on the wire. */
  midTurn?: boolean;
  /** Session identity for a prompt received from an agent. */
  agentSender?: AgentSenderMetadata;
  /**
   * Who delivered this user turn when the chat's own owner did not type it:
   * another chat, a worker wake, or this chat's finished background job.
   * Forge-only presentation and routing metadata, like `agentSender`: no
   * provider serializer reads it. The `{ kind: 'background-exit' }` form is
   * what lets the agent-bus reply lifecycle recognise a job's exit wake turn
   * without matching the notice's wording.
   */
  origin?: MidTurnTellOrigin;
  /** The Layer C block this user turn was sent with, rendered once at turn start. */
  turnContext?: string;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

interface ChatDelta {
  role?: Role;
  content?: string | null;
  /** OpenAI-compat reasoning models sometimes stream assistant text here instead of `content`. */
  reasoning_content?: string | null;
  /** Ollama cloud models may stream reasoning here instead of `reasoning_content`. */
  reasoning?: string | null;
  tool_calls?: ToolCall[];
}

export interface StreamChunk {
  id: string;
  object: 'chat.completion.chunk';
  choices: Array<{
    index: number;
    delta: ChatDelta;
    finish_reason: string | null;
  }>;
  /** Server-side prompt/generation timings, when the provider reports them. */
  timings?: unknown;
  /** Present in the final stream frame when stream_options.include_usage is enabled. */
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  stream: true;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  min_p?: number;
  max_tokens?: number;
  seed?: number;
  frequency_penalty?: number;
  presence_penalty?: number;
  repetition_penalty?: number;
  repeat_penalty?: number;
  repeat_last_n?: number;
  stop?: string | string[];
  reasoning_effort?: 'xhigh' | 'high' | 'medium' | 'low' | 'none';
  tools?: ToolDefinition[];
  /** llama-server extension: reuse the matching prompt prefix from the active slot. */
  cache_prompt?: boolean;
  chat_template_kwargs?: Record<string, unknown>;
  stream_options?: { include_usage?: boolean };
}

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error';
