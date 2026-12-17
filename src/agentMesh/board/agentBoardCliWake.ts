/**
 * Owner-to-CLI board delivery, one truth: a board post addressed to a CLI
 * agent session (`claude|codex|copilot|antigravity:<id>`) reaches a live
 * session immediately and otherwise runs a headless turn detached, appending
 * the agent's answer to the board when it did not post one itself.
 */
import { DEFAULT_ANTIGRAVITY_IDE_STORE } from '../../config/agentBusSchema';
import type { ForgeConfig } from '../../config/types';
import { getLogger } from '../../util/logger';
import { logDetachedRejection } from '../../util/detachedPromise';
import { MAX_INBOUND_CHARS } from '../bus/busContent';
import type { AgentKind, AgentLink } from '../links/chatAgentLinks';
import type { AskAgentRuntime } from '../links/liveSessionDelivery';
import { deliverAgentReply } from '../links/liveSessionDelivery';
import type { AgentBoardStore } from './agentBoardStore';
import { postToAgentBoard } from './agentBoardPost';

const log = getLogger();

/** Sessions a board wake is running on, per extension host: `${agent}:${sessionId}`. */
const inFlight = new Set<string>();

/** Test isolation for the process-wide wake guard. */
export function resetBoardCliWakeForTests(): void {
  inFlight.clear();
}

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
  const { agent, sessionId, workspaceRoot, threadTitle, prompt, runtime, getConfig, onNotice } =
    options;
  const key = `${agent}:${sessionId}`;
  if (inFlight.has(key))
    return `already waking ${agent}; skipped "${threadTitle}" — re-post once it finishes`;
  // Added synchronously, before the first await: two posts to one session in
  // the same tick must not start two writers on it.
  inFlight.add(key);
  const now = Date.now();
  const link: AgentLink = {
    kind: agent,
    sessionId,
    cwd: workspaceRoot,
    title: `${agent} board session`,
    origin: 'first-inbound',
    linkedAt: now,
    lastUsedAt: now,
  };
  const controller = new AbortController();
  let live = false;
  try {
    live = await deliverAgentReply(runtime, agent, link, prompt, controller.signal);
  } catch (error) {
    log.warn(
      `[board] live ${agent} board wake failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (live) {
    inFlight.delete(key);
    return 'woken (live)';
  }
  // No live session took the post: run the turn detached so the panel stays
  // responsive, and append the answer when it lands.
  // The async body also turns a synchronous throw from runHeadless into a
  // rejection, so the guard below is released on every path.
  const background = (async () => {
    const result = await runtime.runHeadless({
      agent,
      link,
      prompt,
      sessionTitle: link.title,
      signal: controller.signal,
      ...(agent === 'antigravity'
        ? {
            appDataDir:
              getConfig().agent_bus?.antigravity_ide_store ?? DEFAULT_ANTIGRAVITY_IDE_STORE,
          }
        : {}),
      onSessionId: () => undefined,
    });
    if (result.status !== 'completed') {
      const message = `board reply from ${agent} did not complete: ${result.error ?? result.status}`;
      onNotice(message);
      log.warn(`[board] ${message}`);
      return;
    }
    const body = truncateReply(result.finalText);
    if (!body) return;
    return appendCliReply(options, body);
  })()
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      onNotice(`board reply from ${agent} failed: ${message}`);
      log.warn(`[board] the background ${agent} board wake failed: ${message}`);
    })
    .finally(() => {
      inFlight.delete(key);
    });
  logDetachedRejection(background, `board: wake ${agent} session ${sessionId}`);
  return `waking ${agent} in background…`;
}
