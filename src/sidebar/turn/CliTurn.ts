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
  let prepared;
  try {
    if (firstCliPrompt) postC({ type: 'backendStarting', message: `Starting ${model.name}…` });
    prepared = await prepareCliChatAgent(model, turnRoot);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // The cloud turn has this line (ProviderTurn.ts:109); the CLI turn was
    // written as a copy of it minus the logging, so a CLI that could not be
    // started left red text in the chat and nothing in the Forge channel —
    // nothing to read after the fact, and the status bar had already moved on.
    log.error(`[AgentLoop] cli setup failed model=${model.name}: ${message}`);
    ctx.events.onBackendError?.(message);
    postC({ type: 'backendDown', message });
    return { kind: 'failed', error: message, finalText: '' };
  }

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
    const sessionId = conv.cli_sessions?.[model.name];
    // CLI agents own their tools, so they cannot call Forge's native
    // update_plan handler. They still receive any existing Forge plan on every
    // turn, including a warm-session resume that otherwise sends only the
    // latest user request.
    const planPrompt =
      conv.plan && !isPlanFinished(conv.plan.items) ? renderPlan(conv.plan.items) : undefined;
    const memoryIndex = isNewChatFirstTurn(conv.messages, conv.compaction)
      ? ctx.listMemoryLines?.()
      : undefined;
    if (memoryIndex?.length) {
      freezeTurnContext(conv.messages, { plan: conv.plan, memoryIndex }, conv.compaction);
    }
    const common = {
      prepared,
      model,
      messages: injectTurnContext(conv.messages, {
        plan: conv.plan,
        ...(memoryIndex?.length ? { memoryIndex } : {}),
      }),
      ...(planPrompt ? { planPrompt } : {}),
      workspaceRoot: turnRoot,
      signal: ctrl.signal,
      onText: (chunk: string) => {
        assistantCreatedAt ??= Date.now();
        postC({ type: 'token', text: chunk, createdAt: assistantCreatedAt });
        ctx.emitAgentProgress({ conversationId: convId, kind: 'commentary', text: chunk });
      },
      onStatus: (detail: string) => {
        // CLI agents execute their tools outside Forge's ToolDispatch, so no
        // native tool-result turn is added to `conv.messages`. Keeping the
        // status only in the live webview made it disappear on the next
        // session sync (and after reload). Persist it as a displayable tool
        // turn as well, preserving the agent's work log in the transcript.
        // Preparation can report a rollback warning before the user's prompt
        // has been accepted. It is useful live, but must not turn a failed
        // startup into a persisted conversation entry.
        if (generationStarted) {
          conv.messages.push({
            role: 'tool',
            content: detail,
            name: prepared.cliName,
          });
          ctx.onTranscriptChanged(conv);
        }
        postC({ type: 'toolActivity', toolName: prepared.cliName, detail });
        ctx.emitAgentProgress({
          conversationId: convId,
          kind: 'status',
          text: summarizeCliProgress(prepared.cliName, detail),
        });
      },
      onPrepared: () => {
        ctx.commitUserPrompt(conv, text, attachments, promptOptions);
        promptOptions?.onStarted?.();
        generationStarted = true;
        ctx.events.onBackendReady?.(model.name);
        ctx.events.onGenerationStarted?.(model.name, convId);
        if (firstCliPrompt) postC({ type: 'ready' });
        postC({ type: 'generationStarted' });
      },
      ...(sessionId ? { sessionId } : {}),
    };
    const result = ctx.cliDriver
      ? await runCliChat({ ...common, driver: ctx.cliDriver })
      : await runWarmCliChat({
          ...common,
          registry: ctx.cliSessions,
          key: { conversationId: conv.id, modelName: model.name },
        });
    finalText = result.finalText;
    if (result.sessionId) {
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
    if (!ctrl.signal.aborted && result.status !== 'completed' && result.status !== 'cancelled') {
      postC({ type: 'error', message: result.error ?? `${model.name} failed.` });
    }
    postC({
      type: 'done',
      finishReason: ctrl.signal.aborted
        ? 'cancelled'
        : result.status === 'completed'
          ? 'stop'
          : result.status,
    });
    if (ctrl.signal.aborted || result.status === 'cancelled') {
      outcome =
        ctx.lifecycle.terminationKind(convId) === 'interrupted'
          ? { kind: 'interrupted', finalText: result.finalText }
          : { kind: 'cancelled', finalText: result.finalText };
    } else if (result.status === 'completed') {
      outcome = { kind: 'completed', finalText: result.finalText, finishReason: 'stop' };
    } else {
      outcome = {
        kind: 'failed',
        error: result.error ?? `${model.name} failed.`,
        finalText: result.finalText,
      };
    }
  } catch (err) {
    outcome = ctrl.signal.aborted
      ? ctx.lifecycle.terminationKind(convId) === 'interrupted'
        ? { kind: 'interrupted', finalText: '' }
        : { kind: 'cancelled', finalText: '' }
      : {
          kind: 'failed',
          error: err instanceof Error ? err.message : String(err),
          finalText: '',
        };
    const message = err instanceof Error ? err.message : String(err);
    log.error(`[AgentLoop] cli chat failed model=${model.name}: ${message}`);
    if (!ctrl.signal.aborted) {
      ctx.events.onBackendError?.(message);
      postC({ type: 'error', message });
    }
    postC({ type: 'done', finishReason: ctrl.signal.aborted ? 'cancelled' : 'error' });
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
