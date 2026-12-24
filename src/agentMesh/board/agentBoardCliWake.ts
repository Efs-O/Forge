/**
 * Board-to-CLI delivery, one truth: a board post addressed to a CLI
 * agent session (`claude|codex|copilot|antigravity:<id>`) reaches a live
 * session immediately and otherwise runs a headless turn detached, appending
 * the agent's answer to the board when it did not post one itself.
 */
import { DEFAULT_ANTIGRAVITY_IDE_STORE } from '../../config/agentBusSchema';
import type { ForgeConfig } from '../../config/types';
import { getLogger } from '../../util/logger';
import { logDetachedRejection } from '../../util/detachedPromise';
import { busPaths } from '../bus/agentBus';
import { MAX_INBOUND_CHARS } from '../bus/busContent';
import { exchangeLogPaths } from '../state/exchangeLog';
import {
  checkAntigravityIdeIdleOnce,
  type IdeIdleCheckDeps,
} from '../links/antigravityIdeIdleCheck';
import type { AgentKind, AgentLink } from '../links/chatAgentLinks';
import { findInStore } from '../links/agentTargetStores';
import {
  findSession,
  type ChatAgentSession,
  type ConversationSessionHost,
} from '../links/chatAgentSessions';
import type { AskAgentRuntime } from '../links/liveSessionDelivery';
import { deliverAgentReply } from '../links/liveSessionDelivery';
import {
  claimHeadlessSession,
  releaseHeadlessSession,
  resetHeadlessSessionGuardForTests,
} from '../links/headlessSessionGuard';
import type { AgentBoardStore } from './agentBoardStore';
import { postToAgentBoard, type AgentBoardPostHooks } from './agentBoardPost';

const log = getLogger();

/** Test isolation for the process-wide wake guard. */
export function resetBoardCliWakeForTests(): void {
  resetHeadlessSessionGuardForTests();
}

type BoardCliFindInStore = (
  agent: AgentKind,
  sessionId: string,
  cwd: string,
  signal?: AbortSignal,
) => Promise<{ sessionId: string; cwd?: string; title: string; ideStore?: true } | undefined>;

export interface BoardCliWakeOptions {
  agent: AgentKind;
  sessionId: string;
  workspaceRoot: string;
  threadId: string;
  threadTitle: string;
  /** The seq of the post that triggered the wake; a later post by the same session counts as its reply. */
  triggerSeq: number;
  prompt: string;
  store: AgentBoardStore;
  runtime: AskAgentRuntime;
  getConfig: () => ForgeConfig;
  onNotice: (message: string) => void;
  /** Recorded session lookup across this window's open chats; skips `findInStore` when known. */
  findRecordedSession?: (agent: AgentKind, sessionId: string) => ChatAgentSession | undefined;
  /** Override for store lookup in unit tests; defaults to `findInStore`. */
  findInStore?: BoardCliFindInStore;
  busRoot?: string;
  ideIdleDeps?: IdeIdleCheckDeps;
}

function goneBoardNotice(agent: AgentKind, sessionId: string): string {
  return `board: ${agent} session ${sessionId} no longer exists in ${agent}'s store; the post is on the board but nothing was delivered.`;
}

function notFoundBoardNotice(agent: AgentKind, sessionId: string): string {
  return `board: ${agent} session not found: ${sessionId}; the post is on the board but nothing was delivered.`;
}

function failedBoardNotice(agent: AgentKind, sessionId: string, reason: string): string {
  return `board: waking ${agent} session ${sessionId} failed: ${reason}; the post is on the board.`;
}

async function resolveAntigravityAppDataDir(
  options: BoardCliWakeOptions,
  signal: AbortSignal,
): Promise<{ found: true; appDataDir?: string } | { found: false }> {
  if (options.agent !== 'antigravity') return { found: true };
  const ideStore = (): string =>
    options.getConfig().agent_bus?.antigravity_ide_store ?? DEFAULT_ANTIGRAVITY_IDE_STORE;
  const recorded = options.findRecordedSession?.(options.agent, options.sessionId);
  if (recorded)
    return recorded.ideStore ? { found: true, appDataDir: ideStore() } : { found: true };
  const lookup = options.findInStore
    ? await options.findInStore(options.agent, options.sessionId, options.workspaceRoot, signal)
    : await findInStore(
        options.getConfig(),
        options.agent,
        options.sessionId,
        options.workspaceRoot,
        signal,
      );
  if (!lookup) return { found: false };
  return lookup.ideStore ? { found: true, appDataDir: ideStore() } : { found: true };
}

/** Cut a reply to the board's inbound limit, ending with `…` when it was cut. */
function truncateReply(finalText: string): string {
  const text = finalText.trim();
  if (text.length <= MAX_INBOUND_CHARS) return text;
  return `${text.slice(0, MAX_INBOUND_CHARS - 1)}…`;
}

/**
 * Append the CLI agent's answer to the board, unless the thread closed while
 * the CLI was thinking or the agent already posted its reply itself.
 */
async function appendCliReply(options: BoardCliWakeOptions, body: string): Promise<void> {
  const { agent, sessionId, threadId, threadTitle, triggerSeq, store, onNotice } = options;
  try {
    const thread = store.readThread(threadId);
    if (!thread || thread.state !== 'open') return;
    const senderId = `${agent}:${sessionId}`;
    if (thread.events.some((event) => event.from.id === senderId && event.seq > triggerSeq)) return;
    const result = await postToAgentBoard(store, {
      thread: threadId,
      body,
      from: { kind: 'cli_agent', id: senderId, name: agent },
      to: 'owner',
    });
    if (!result.ok) {
      onNotice(result.error);
      log.warn(`[board] the ${agent} reply to "${threadTitle}" was refused: ${result.error}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    onNotice(`board reply from ${agent} could not be appended: ${message}`);
    log.warn(`[board] appending the ${agent} board reply failed: ${message}`);
  }
}

async function checkIdeStoreIdleOnce(
  options: BoardCliWakeOptions,
  storeName: string,
): Promise<string | undefined> {
  const idle = await checkAntigravityIdeIdleOnce({
    sessionId: options.sessionId,
    storeName,
    logPath: exchangeLogPaths(options.busRoot ?? busPaths().root).log,
    maxAgeMs: options.getConfig().agent_links?.headless_timeout_ms,
    ...(options.ideIdleDeps ? { deps: options.ideIdleDeps } : {}),
  });
  if (idle.ok) return undefined;
  const message = `board: ${idle.error}`;
  options.onNotice(message);
  log.warn(`[board] ${message}`);
  return idle.error;
}

function reportWakeFailure(
  agent: AgentKind,
  sessionId: string,
  error: unknown,
  onNotice: (message: string) => void,
): string {
  const reason = error instanceof Error ? error.message : String(error);
  const message = failedBoardNotice(agent, sessionId, reason);
  onNotice(message);
  log.warn(`[board] ${message}`);
  return message;
}

async function runDetachedBoardWake(
  options: BoardCliWakeOptions,
  link: AgentLink,
  signal: AbortSignal,
): Promise<void> {
  const { agent, sessionId, prompt, runtime, onNotice } = options;
  const resolved = await resolveAntigravityAppDataDir(options, signal);
  if (!resolved.found) {
    const message = notFoundBoardNotice(agent, sessionId);
    onNotice(message);
    log.warn(`[board] ${message}`);
    return;
  }
  const appDataDir = resolved.appDataDir;
  if (appDataDir && (await checkIdeStoreIdleOnce(options, appDataDir))) return;
  const result = await runtime.runHeadless({
    agent,
    link,
    prompt,
    sessionTitle: link.title,
    signal,
    ...(appDataDir ? { appDataDir } : {}),
    onSessionId: () => undefined,
  });
  if (result.status !== 'completed') {
    const message = result.sessionGone
      ? goneBoardNotice(agent, sessionId)
      : failedBoardNotice(agent, sessionId, result.error ?? result.status);
    onNotice(message);
    log.warn(`[board] ${message}`);
    return;
  }
  const body = truncateReply(result.finalText);
  if (!body) return;
  return appendCliReply(options, body);
}

/**
 * Wake one CLI session from a board post addressed to it. A live session takes
 * the post immediately and posts its own reply through the wake prompt; with
 * no live session a headless turn runs detached — the webview is never blocked
 * — and its answer is appended to the open thread when the agent did not post
 * one itself. One wake per session is in flight at a time: a second post to the
 * same session is refused with a notice naming the skipped thread, so the owner
 * can re-post deliberately instead of colliding two writers.
 */
export async function wakeCliFromBoard(options: BoardCliWakeOptions): Promise<string> {
  const { agent, sessionId, workspaceRoot, threadTitle, prompt, runtime, onNotice } = options;
  const resolvedRoot = workspaceRoot.trim();
  if (!resolvedRoot) {
    const message = `board: cannot wake ${agent} session ${sessionId}: no workspace folder is open; the post is on the board.`;
    onNotice(message);
    log.warn(`[board] ${message}`);
    return message;
  }
  // Claimed synchronously, before the first await: two posts to one session in
  // the same tick must not start two writers on it.
  const busRoot = options.busRoot ?? busPaths().root;
  let claimed: boolean;
  try {
    claimed = claimHeadlessSession(agent, sessionId, { busRoot });
  } catch (error) {
    return reportWakeFailure(agent, sessionId, error, onNotice);
  }
  if (!claimed)
    return `already waking ${agent}; skipped "${threadTitle}" — re-post once it finishes`;
  const now = Date.now();
  const link: AgentLink = {
    kind: agent,
    sessionId,
    cwd: resolvedRoot,
    title: `${agent} board session`,
    origin: 'first-inbound',
    linkedAt: now,
    lastUsedAt: now,
  };
  const controller = new AbortController();
  let handedOff = false;
  try {
    let live = false;
    try {
      live = await deliverAgentReply(runtime, agent, link, prompt, controller.signal);
    } catch (error) {
      log.warn(
        `[board] live ${agent} board wake failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (live) return 'woken (live)';
    if (runtime.hasLocalTranscript?.(agent, link) === false) {
      const message = goneBoardNotice(agent, sessionId);
      onNotice(message);
      log.warn(`[board] ${message}`);
      return message;
    }
    const recorded = options.findRecordedSession?.(agent, sessionId);
    if (agent === 'antigravity' && recorded?.ideStore) {
      const ideStoreName =
        options.getConfig().agent_bus?.antigravity_ide_store ?? DEFAULT_ANTIGRAVITY_IDE_STORE;
      const busy = await checkIdeStoreIdleOnce(options, ideStoreName);
      if (busy) return busy;
    }
    handedOff = true;
    const background = runDetachedBoardWake(options, link, controller.signal)
      .catch((error) => {
        reportWakeFailure(agent, sessionId, error, onNotice);
      })
      .finally(() => {
        releaseHeadlessSession(agent, sessionId);
      });
    logDetachedRejection(background, `board: wake ${agent} session ${sessionId}`);
    return `waking ${agent} in background…`;
  } catch (error) {
    return reportWakeFailure(agent, sessionId, error, onNotice);
  } finally {
    if (!handedOff) releaseHeadlessSession(agent, sessionId);
  }
}

export interface BoardCliSessionFacade {
  status(): { conversations: readonly { id: string; archived?: boolean }[] };
  getConversation?: (id: string) => ConversationSessionHost | undefined;
}

/** Find a recorded CLI session across this window's open (non-archived) chats. */
export function findRecordedSessionInFacade(
  facade: BoardCliSessionFacade | undefined,
  agent: AgentKind,
  sessionId: string,
): ChatAgentSession | undefined {
  if (!facade?.getConversation) return undefined;
  for (const chat of facade.status().conversations) {
    if (chat.archived) continue;
    const conversation = facade.getConversation(chat.id);
    if (!conversation) continue;
    const match = findSession(conversation, agent, sessionId);
    if (match) return match;
  }
  return undefined;
}

export interface BoardCliWakerOptions {
  runtime: AskAgentRuntime;
  getConfig: () => ForgeConfig;
  getWorkspaceRoot: () => string | undefined;
  findRecordedSession?: (agent: AgentKind, sessionId: string) => ChatAgentSession | undefined;
  findInStore?: BoardCliFindInStore;
  busRoot?: string;
  ideIdleDeps?: IdeIdleCheckDeps;
}

export interface BoardCliWakerPostContext {
  store: AgentBoardStore;
  cwd?: string | undefined;
  onNotice: (message: string, threadId: string) => void;
}

/** Shared factory for wiring CLI board wakes into the panel, chat tool, and forge.sh route. */
export function createBoardCliWaker(
  deps: BoardCliWakerOptions,
): (context: BoardCliWakerPostContext) => NonNullable<AgentBoardPostHooks['wakeCli']> {
  return ({ store, cwd, onNotice }) =>
    (agent, sessionId, prompt, triggerSeq, threadId, threadTitle) =>
      wakeCliFromBoard({
        agent,
        sessionId,
        workspaceRoot: cwd ?? deps.getWorkspaceRoot() ?? '',
        threadId,
        threadTitle: threadTitle || store.readThread(threadId)?.title || '',
        triggerSeq,
        prompt,
        store,
        runtime: deps.runtime,
        getConfig: deps.getConfig,
        onNotice: (notice) => onNotice(notice, threadId),
        ...(deps.findRecordedSession ? { findRecordedSession: deps.findRecordedSession } : {}),
        ...(deps.findInStore ? { findInStore: deps.findInStore } : {}),
        ...(deps.busRoot ? { busRoot: deps.busRoot } : {}),
        ...(deps.ideIdleDeps ? { ideIdleDeps: deps.ideIdleDeps } : {}),
      });
}
