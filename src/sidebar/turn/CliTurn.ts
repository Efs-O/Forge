/**
 * A turn served by a local CLI agent (claude, codex) rather than a model
 * endpoint.
 *
 * Split out of `AgentLoop`: it shares the turn lifecycle and checkpointing but
 * none of the request building — there is no context window to budget, no tool
 * registry to advertise, and the agent owns its own loop.
 */

import type { ModelConfig } from '../../config/types';
import type { AttachmentData, HostToWebview } from '../messageBridge';
import type { ConversationRuntime } from '../conversation/sessionTypes';
import type { CliAgentDriver } from '../../cliAgents/CliAgentDriver';
import type { CliSessionRegistry } from '../../cliAgents/CliSessionRegistry';
import { prepareCliChatAgent, runCliChat, runWarmCliChat } from '../../cliAgents/CliChatRunner';
import { recordModelUsage } from '../modelManager/usageTracker';
import type { SidebarProviderEvents } from '../AgentLoop';
import type { TurnLifecycle } from './TurnLifecycle';
import { getLogger } from '../../util/logger';
import type { UserPromptOptions } from '../transcriptMutations';
import { isPlanFinished, renderPlan } from '../../tools/planTools';
import { freezeTurnContext, injectTurnContext, isNewChatFirstTurn } from './turnContext';
import type { ForgeTurnOutcome } from './turnOutcome';
import { summarizeCliProgress, type AgentProgressEvent } from './AgentProgress';

const log = getLogger();

/** What the chat reads when the CLI conversation this chat had been resuming
 *  no longer exists, in place of the CLI's own `conversation "…" not found`.
 *  The stored id is dropped in the same turn, so the next message starts a
 *  fresh conversation. */
const CLI_SESSION_GONE_TEXT =
  'The Antigravity conversation this chat was using no longer exists; your next message starts a new one.';

export interface CliTurnContext {
  workspaceRoot: string;
  lifecycle: TurnLifecycle;
  events: SidebarProviderEvents;
  cliSessions: CliSessionRegistry;
  /** Reads the current workspace memory index for a new chat's first turn. */
  listMemoryLines?: () => readonly string[];
  cliDriver?: CliAgentDriver;
  getConfigPath?: () => string;
  /** Appends the user's message and titles the conversation on the first one. */
  commitUserPrompt: (
    conv: ConversationRuntime,
    text: string,
    attachments?: AttachmentData[],
    options?: UserPromptOptions,
  ) => void;
  onTranscriptChanged: (conv: ConversationRuntime) => void;
  emitAgentProgress: (event: AgentProgressEvent) => void;
}

type PreparedCliAgent = Awaited<ReturnType<typeof prepareCliChatAgent>>;
type CliChatResult = Awaited<ReturnType<typeof runCliChat>>;

async function prepareCliAgentOrFail(
  ctx: CliTurnContext,
  model: ModelConfig,
  turnRoot: string,
  firstCliPrompt: boolean,
  postC: (msg: HostToWebview) => void,
): Promise<{ ok: true; prepared: PreparedCliAgent } | { ok: false; outcome: ForgeTurnOutcome }> {
  try {
    if (firstCliPrompt) postC({ type: 'backendStarting', message: `Starting ${model.name}…` });
    const prepared = await prepareCliChatAgent(model, turnRoot);
    return { ok: true, prepared };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // The cloud turn has this line (ProviderTurn.ts:109); the CLI turn was
    // written as a copy of it minus the logging, so a CLI that could not be
    // started left red text in the chat and nothing in the Forge channel.
    log.error(`[AgentLoop] cli setup failed model=${model.name}: ${message}`);
    ctx.events.onBackendError?.(message);
    postC({ type: 'backendDown', message });
    return { ok: false, outcome: { kind: 'failed', error: message, finalText: '' } };
  }
}

interface CliRunCallbacks {
  isGenerationStarted: () => boolean;
  setAssistantCreatedAt: (ts: number) => void;
  getAssistantCreatedAt: () => number | undefined;
}

function buildCliChatCommon(
  ctx: CliTurnContext,
  conv: ConversationRuntime,
  model: ModelConfig,
  prepared: PreparedCliAgent,
  signal: AbortSignal,
  postC: (msg: HostToWebview) => void,
  callbacks: CliRunCallbacks,
) {
  const convId = conv.id;
  const turnRoot = conv.workFolder ?? ctx.workspaceRoot;
  const sessionId = conv.cli_sessions?.[model.name];
  const planPrompt =
    conv.plan && !isPlanFinished(conv.plan.items) ? renderPlan(conv.plan.items) : undefined;
  const memoryIndex = isNewChatFirstTurn(conv.messages, conv.compaction)
    ? ctx.listMemoryLines?.()
    : undefined;
  if (memoryIndex?.length) {
    freezeTurnContext(conv.messages, { plan: conv.plan, memoryIndex }, conv.compaction);
  }
  return {
    prepared,
    model,
    messages: injectTurnContext(conv.messages, {
      plan: conv.plan,
      ...(memoryIndex?.length ? { memoryIndex } : {}),
    }),
    ...(planPrompt ? { planPrompt } : {}),
    workspaceRoot: turnRoot,
    signal,
    onText: (chunk: string) => {
      const ts = callbacks.getAssistantCreatedAt() ?? Date.now();
      callbacks.setAssistantCreatedAt(ts);
      postC({ type: 'token', text: chunk, createdAt: ts });
      ctx.emitAgentProgress({ conversationId: convId, kind: 'commentary', text: chunk });
    },
    onStatus: (detail: string) => {
      if (callbacks.isGenerationStarted()) {
        conv.messages.push({ role: 'tool', content: detail, name: prepared.cliName });
        ctx.onTranscriptChanged(conv);
      }
      postC({ type: 'toolActivity', toolName: prepared.cliName, detail });
      ctx.emitAgentProgress({
        conversationId: convId,
        kind: 'status',
        text: summarizeCliProgress(prepared.cliName, detail),
      });
    },
    ...(sessionId ? { sessionId } : {}),
  };
}

function applyCliTurnResult(
  ctx: CliTurnContext,
  conv: ConversationRuntime,
  model: ModelConfig,
  result: CliChatResult,
  assistantCreatedAt: number | undefined,
  signal: AbortSignal,
  postC: (msg: HostToWebview) => void,
): ForgeTurnOutcome {
  if (result.sessionGone) {
    // The stored CLI conversation is gone. Delete it here as well as the
    // session clearing its own copy: `CliChatRunner` reads this field on the
    // next turn, and leaving the dead id in it would fail that turn the same
    // way.
    const sessions = { ...conv.cli_sessions };
    delete sessions[model.name];
    conv.cli_sessions = sessions;
    ctx.onTranscriptChanged(conv);
  } else if (result.sessionId) {
    conv.cli_sessions = { ...conv.cli_sessions, [model.name]: result.sessionId };
    ctx.onTranscriptChanged(conv);
  }
  if (result.assistantText) {
    conv.messages.push({
      role: 'assistant',
      content: result.assistantText,
      createdAt: assistantCreatedAt ?? Date.now(),
    });
    ctx.onTranscriptChanged(conv);
  }
  const failureText = result.sessionGone
    ? CLI_SESSION_GONE_TEXT
    : (result.error ?? `${model.name} failed.`);
  if (!signal.aborted && result.status !== 'completed' && result.status !== 'cancelled') {
    postC({ type: 'error', message: failureText });
  }
  postC({
    type: 'done',
    finishReason: signal.aborted
      ? 'cancelled'
      : result.status === 'completed'
        ? 'stop'
        : result.status,
  });
  if (signal.aborted || result.status === 'cancelled') {
    return ctx.lifecycle.terminationKind(conv.id) === 'interrupted'
      ? { kind: 'interrupted', finalText: result.finalText }
      : { kind: 'cancelled', finalText: result.finalText };
  }
  if (result.status === 'completed') {
    return { kind: 'completed', finalText: result.finalText, finishReason: 'stop' };
  }
  return {
    kind: 'failed',
    error: failureText,
    finalText: result.finalText,
  };
}

function handleCliTurnError(
  ctx: CliTurnContext,
  convId: string,
  model: ModelConfig,
  signal: AbortSignal,
  postC: (msg: HostToWebview) => void,
  err: unknown,
): ForgeTurnOutcome {
  const message = err instanceof Error ? err.message : String(err);
  log.error(`[AgentLoop] cli chat failed model=${model.name}: ${message}`);
  if (!signal.aborted) {
    ctx.events.onBackendError?.(message);
    postC({ type: 'error', message });
  }
  postC({ type: 'done', finishReason: signal.aborted ? 'cancelled' : 'error' });
  if (!signal.aborted) return { kind: 'failed', error: message, finalText: '' };
  return ctx.lifecycle.terminationKind(convId) === 'interrupted'
    ? { kind: 'interrupted', finalText: '' }
    : { kind: 'cancelled', finalText: '' };
}

export async function runCliTurn(
  ctx: CliTurnContext,
  conv: ConversationRuntime,
  model: ModelConfig,
  text: string,
  attachments: AttachmentData[] | undefined,
  postC: (msg: HostToWebview) => void,
  promptOptions?: UserPromptOptions,
): Promise<ForgeTurnOutcome> {
  const convId = conv.id;
  const turnRoot = conv.workFolder ?? ctx.workspaceRoot;
  // Only the first prompt in a conversation actually starts the CLI agent;
  // later turns resume the warm session, so suppress the start/ready chatter.
  const firstCliPrompt = !conv.cli_sessions?.[model.name];
  const init = await prepareCliAgentOrFail(ctx, model, turnRoot, firstCliPrompt, postC);
  if (!init.ok) return init.outcome;

  const ctrl = new AbortController();
  ctx.lifecycle.register(convId, ctrl);
  conv.active_model ??= model.name;
  conv.updatedAt = Date.now();
  const configPath = ctx.getConfigPath?.();
  if (configPath) recordModelUsage(configPath, model.name);

  ctx.lifecycle.markStreaming(convId);
  let generationStarted = false;
  let finalText = '';
  let assistantCreatedAt: number | undefined;
  let outcome: ForgeTurnOutcome | undefined;

  try {
    // Before `buildCliChatCommon`: it copies the transcript, and a copy taken
    // first would send the CLI the previous message instead of this one.
    ctx.commitUserPrompt(conv, text, attachments, promptOptions);
    promptOptions?.onStarted?.();
    generationStarted = true;
    ctx.events.onBackendReady?.(model.name);
    ctx.events.onGenerationStarted?.(model.name, convId);
    if (firstCliPrompt) postC({ type: 'ready' });
    postC({ type: 'generationStarted' });
    const common = buildCliChatCommon(ctx, conv, model, init.prepared, ctrl.signal, postC, {
      isGenerationStarted: () => generationStarted,
      setAssistantCreatedAt: (ts) => {
        assistantCreatedAt ??= ts;
      },
      getAssistantCreatedAt: () => assistantCreatedAt,
    });
    const result = ctx.cliDriver
      ? await runCliChat({ ...common, driver: ctx.cliDriver })
      : await runWarmCliChat({
          ...common,
          registry: ctx.cliSessions,
          key: { conversationId: conv.id, modelName: model.name },
        });
    finalText = result.finalText;
    outcome = applyCliTurnResult(ctx, conv, model, result, assistantCreatedAt, ctrl.signal, postC);
  } catch (err) {
    outcome = handleCliTurnError(ctx, convId, model, ctrl.signal, postC, err);
  } finally {
    ctx.lifecycle.clearStreaming(convId);
    conv.updatedAt = Date.now();
    try {
      if (generationStarted) {
        // The turn's own error path threw before deciding, which is a failure.
        ctx.events.onGenerationFinished?.(model.name, convId, finalText, outcome?.kind ?? 'failed');
      }
    } finally {
      ctx.lifecycle.settle(convId);
    }
  }
  if (!outcome) throw new Error('Turn ended before an outcome was recorded.');
  return outcome;
}
