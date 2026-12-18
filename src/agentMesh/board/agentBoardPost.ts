import { randomUUID } from 'crypto';
import { MAX_INBOUND_CHARS } from '../bus/busContent';
import type { AgentBoardEvent, AgentBoardStore, AgentBoardThread } from './agentBoardStore';
import { CLI_TARGET, isCliAgentName } from './agentBoardLabels';
import { wrapUntrusted } from '../../tools/untrustedText';

const HOUR = 60 * 60_000;
const OWNER_WINDOW = 10 * 60_000;
const MIB = 1024 * 1024;
const isWakeTarget = (target: string | undefined): target is string =>
  Boolean(target && target !== 'owner');
// once-flag: the oversize-board warning is printed once per host, not once per chat.
let sizeWarningSent = false;

export interface AgentBoardPostInput {
  thread?: string;
  title?: string;
  body: string;
  to?: string;
  from: AgentBoardEvent['from'];
}

export interface AgentBoardPostHooks {
  wake?: (target: string, text: string) => Promise<string>;
  /**
   * Wake a CLI agent session a post addressed to it (`claude|codex|copilot|
   * antigravity:<sessionId>`): live delivery first, a detached headless turn
   * as the fallback. `triggerSeq` is the seq of the post being woken for, so
   * the wake can tell the agent's own reply apart from earlier posts.
   */
  wakeCli?: (
    agent: 'claude' | 'codex' | 'copilot' | 'antigravity',
    sessionId: string,
    text: string,
    triggerSeq: number,
    threadId: string,
    threadTitle: string,
  ) => Promise<string>;
  notifyOwner?: (text: string) => Promise<{ kind: 'queued' } | { kind: 'refused'; error: string }>;
}

export type AgentBoardPostResult =
  | { ok: false; error: string }
  | { ok: true; event: AgentBoardEvent; threadId: string; title: string; wake: string };

const cleanTitle = (title: string): string =>
  // eslint-disable-next-line no-control-regex -- titles are rendered on one line.
  title.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim();

function refusal(error: string): AgentBoardPostResult {
  return { ok: false, error };
}

function missingAgentBoardThreadMessage(threadId: string, count: number): string {
  return `no board thread ${threadId} on this board (threads: ${count})`;
}

function otherAgentBoardThreadMessage(threadId: string): string {
  return `thread ${threadId} belongs to another repository's board`;
}

function closedAgentBoardThreadMessage(threadId: string): string {
  return `thread ${threadId} is closed; start a new one`;
}

export function lookupAgentBoardThread(
  store: AgentBoardStore,
  threadId: string,
):
  | { kind: 'found'; thread: AgentBoardThread }
  | { kind: 'other-board' }
  | { kind: 'missing'; count: number } {
  const events = store.readEvents();
  if (events.some((event) => event.threadId === threadId && event.board !== store.board))
    return { kind: 'other-board' };
  const thread = store.readThread(threadId);
  return thread
    ? { kind: 'found', thread }
    : { kind: 'missing', count: store.readThreads().length };
}

export function agentBoardLookupMessage(
  result: ReturnType<typeof lookupAgentBoardThread>,
  threadId: string,
): string | undefined {
  if (result.kind === 'found') return undefined;
  if (result.kind === 'other-board') return otherAgentBoardThreadMessage(threadId);
  return missingAgentBoardThreadMessage(threadId, result.count);
}

export async function deliverGuardedBoardWake(
  chatId: string,
  text: string,
  guards: {
    isClosed: (id: string) => boolean;
    isHeld: (id: string) => boolean;
    deliver: (id: string, message: string) => Promise<void>;
  },
): Promise<string> {
  if (guards.isClosed(chatId)) return `chat ${chatId} is closed; not woken`;
  if (!guards.isHeld(chatId)) return `chat ${chatId} is not open in any window; not woken`;
  await guards.deliver(chatId, text);
  return 'woken';
}

export type AgentBoardCloseResult =
  | { ok: false; error: string }
  | { ok: true; event: AgentBoardEvent };

export async function closeAgentBoardThread(
  store: AgentBoardStore,
  threadId: string,
  from: AgentBoardEvent['from'],
): Promise<AgentBoardCloseResult> {
  const result = await store.appendChecked((events) => {
    const boardEvents = events.filter((event) => event.board === store.board);
    const thread = boardEvents.filter((event) => event.threadId === threadId);
    if (!thread.length)
      return {
        ok: false,
        error: missingAgentBoardThreadMessage(
          threadId,
          new Set(boardEvents.map((event) => event.threadId)).size,
        ),
      };
    if (thread.some((event) => event.kind === 'close'))
      return { ok: false, error: closedAgentBoardThreadMessage(threadId) };
    return { ok: true, input: { threadId, from, kind: 'close' as const } };
  });
  return result;
}

function countOpenBoardThreads(boardEvents: readonly AgentBoardEvent[]): number {
  const boardThreads = new Map<string, AgentBoardEvent[]>();
  for (const event of boardEvents) {
    const current = boardThreads.get(event.threadId) ?? [];
    current.push(event);
    boardThreads.set(event.threadId, current);
  }
  return [...boardThreads.values()].filter(
    (items) => !items.some((event) => event.kind === 'close'),
  ).length;
}

function validateBoardPostTarget(
  allEvents: readonly AgentBoardEvent[],
  boardEvents: readonly AgentBoardEvent[],
  threadEvents: readonly AgentBoardEvent[],
  store: AgentBoardStore,
  thread: string | undefined,
  now: number,
): string | undefined {
  if (thread && allEvents.some((event) => event.threadId === thread && event.board !== store.board))
    return otherAgentBoardThreadMessage(thread);
  if (thread && !threadEvents.length)
    return missingAgentBoardThreadMessage(
      thread,
      new Set(boardEvents.map((event) => event.threadId)).size,
    );
  if (thread && threadEvents.some((event) => event.kind === 'close'))
    return closedAgentBoardThreadMessage(thread);
  if (!thread && countOpenBoardThreads(boardEvents) >= 50)
    return 'this board has 50 open threads; close one first';
  const recent = threadEvents.filter((event) => event.ts >= now - HOUR);
  if (
    thread &&
    recent.filter((event) => event.kind === 'start' || event.kind === 'post').length >= 200
  )
    return `thread ${thread} has 200 posts in the last hour; wait or start a new thread`;
  return undefined;
}

function prepareBoardPost(
  allEvents: readonly AgentBoardEvent[],
  store: AgentBoardStore,
  input: AgentBoardPostInput,
  threadId: string,
  title: string | undefined,
): {
  decision: ReturnType<Parameters<AgentBoardStore['appendChecked']>[0]>;
  wakeLimited: boolean;
  ownerLimited: boolean;
  resolvedTitle: string;
} {
  const { thread, body, to, from } = input;
  const now = store.now();
  const boardEvents = allEvents.filter((event) => event.board === store.board);
  const threadEvents = thread ? boardEvents.filter((event) => event.threadId === thread) : [];
  const error = validateBoardPostTarget(allEvents, boardEvents, threadEvents, store, thread, now);
  if (error) {
    return {
      decision: { ok: false, error },
      wakeLimited: false,
      ownerLimited: false,
      resolvedTitle: title ?? '',
    };
  }
  const recent = threadEvents.filter((event) => event.ts >= now - HOUR);
  const wakeLimited = Boolean(
    isWakeTarget(to) &&
    recent.filter((event) => event.from.kind !== 'system' && isWakeTarget(event.to)).length >= 20,
  );
  const ownerLimited = threadEvents.some(
    (event) => event.to === 'owner' && event.ts >= now - OWNER_WINDOW,
  );
  const resolvedTitle = title ?? threadEvents.find((event) => event.title)?.title ?? '';
  return {
    decision: {
      ok: true,
      input: {
        threadId,
        from,
        kind: thread ? ('post' as const) : ('start' as const),
        ...(title ? { title } : {}),
        body,
        ...(to ? { to } : {}),
      },
    },
    wakeLimited,
    ownerLimited,
    resolvedTitle,
  };
}

/** The wake prompt for a CLI session: the post inline, plus how to reply on the board. */
function cliWakePrompt(
  resolvedTitle: string,
  threadId: string,
  from: AgentBoardPostInput['from'],
  body: string,
): string {
  const replyTo = from.kind === 'owner' ? 'owner' : from.id;
  return `New post in agent board thread "${wrapUntrusted(resolvedTitle, 'Agent board thread title')}" (${threadId}) from ${from.name}.\n${wrapUntrusted(body, 'Agent board post')}\nReply on this thread with board_post (thread ${threadId}, to ${replyTo}); read the thread with board_read first if you need its history, and load_tool_group agents first if board_post is not loaded.`;
}

/**
 * A post addressed to a CLI session: wake it through `hooks.wakeCli` when one
 * is wired, and keep the wait-only notice when it is not.
 */
async function wakeCliBoardTarget(
  hooks: AgentBoardPostHooks,
  params: {
    to: string;
    resolvedTitle: string;
    threadId: string;
    from: AgentBoardPostInput['from'];
    body: string;
    triggerSeq: number;
  },
): Promise<string> {
  const { to, resolvedTitle, threadId, from, body, triggerSeq } = params;
  const agent = to.slice(0, to.indexOf(':'));
  if (!hooks.wakeCli || !isCliAgentName(agent))
    return ` ${agent} is not pushed; it sees this with forge.sh board wait`;
  try {
    return ` ${await hooks.wakeCli(agent, to.slice(agent.length + 1), cliWakePrompt(resolvedTitle, threadId, from, body), triggerSeq, threadId, resolvedTitle)}`;
  } catch (error) {
    return ` not woken (${error instanceof Error ? error.message : String(error)})`;
  }
}

async function notifyBoardPost(
  store: AgentBoardStore,
  hooks: AgentBoardPostHooks,
  params: {
    threadId: string;
    resolvedTitle: string;
    from: AgentBoardPostInput['from'];
    body: string;
    to: string | undefined;
    wakeLimited: boolean;
    ownerLimited: boolean;
    triggerSeq: number;
  },
): Promise<string> {
  const { threadId, resolvedTitle, from, body, to, wakeLimited, ownerLimited, triggerSeq } = params;
  let wake = '';
  if (wakeLimited) {
    wake = ' posted; not woken (wake limit for this thread)';
  } else if (to && CLI_TARGET.test(to)) {
    wake = await wakeCliBoardTarget(hooks, { threadId, resolvedTitle, from, body, to, triggerSeq });
  } else if (to === 'owner') {
    if (!ownerLimited && hooks.notifyOwner) {
      const notice = await hooks.notifyOwner(
        `Agent board: ${resolvedTitle} — ${from.name}: ${body.slice(0, 300)}`,
      );
      wake = notice.kind === 'queued' ? ' owner notified' : ` not notified (${notice.error})`;
    } else
      wake = ownerLimited
        ? ' owner notification rate limited'
        : ' owner not notified (no notifier)';
  } else if (to && hooks.wake) {
    const text = `New post in board thread "${wrapUntrusted(resolvedTitle, 'Agent board thread title')}" (${threadId}) from ${from.name}. Read it with board_read (load_tool_group agents first if it is not loaded).`;
    try {
      wake = ` ${await hooks.wake(to, text)}`;
    } catch (error) {
      wake = ` not woken (${error instanceof Error ? error.message : String(error)})`;
    }
  }
  const threshold = store.sizeWarningBytes;
  if (!sizeWarningSent && threshold !== undefined && hooks.notifyOwner) {
    const size = store.fileSizeBytes();
    if (size > threshold) {
      sizeWarningSent = true;
      const mib = Math.ceil(size / MIB);
      await hooks.notifyOwner(
        `The agent board file is ${mib} MiB (over 32 MiB). Old threads are kept; compaction is not built yet.`,
      );
    }
  }
  return wake;
}

export async function postToAgentBoard(
  store: AgentBoardStore,
  input: AgentBoardPostInput,
  hooks: AgentBoardPostHooks = {},
): Promise<AgentBoardPostResult> {
  const { thread, body, to, from } = input;
  if (body.length > MAX_INBOUND_CHARS)
    return refusal(`body is ${body.length} characters; the limit is 16000`);
  const title = input.title === undefined ? undefined : cleanTitle(input.title);
  if (!thread && !title) return refusal('title is required to start a thread');
  if (to && (to === from.id || (from.kind === 'cli_agent' && to === from.name)))
    return refusal('to names yourself; leave it out or name another participant');
  const threadId = thread ?? randomUUID();
  let wakeLimited = false;
  let ownerLimited = false;
  let resolvedTitle = title ?? '';
  const appended = await store.appendChecked((allEvents) => {
    const prepared = prepareBoardPost(allEvents, store, input, threadId, title);
    wakeLimited = prepared.wakeLimited;
    ownerLimited = prepared.ownerLimited;
    resolvedTitle = prepared.resolvedTitle;
    return prepared.decision;
  });
  if (!appended.ok) return refusal(appended.error);
  const wake = await notifyBoardPost(store, hooks, {
    threadId,
    resolvedTitle,
    from,
    body,
    to,
    wakeLimited,
    ownerLimited,
    triggerSeq: appended.event.seq,
  });
  return { ok: true, event: appended.event, threadId, title: resolvedTitle, wake };
}

/** Test isolation for the process-wide once-per-start size warning. */
export function resetAgentBoardSizeWarningForTests(): void {
  sizeWarningSent = false;
}
