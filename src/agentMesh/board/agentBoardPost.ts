import { randomUUID } from 'crypto';
import { MAX_INBOUND_CHARS } from '../bus/busContent';
import type { AgentBoardEvent, AgentBoardStore, AgentBoardThread } from './agentBoardStore';

const HOUR = 60 * 60_000;
const OWNER_WINDOW = 10 * 60_000;
const CLI_TARGET = /^(claude|codex|copilot|antigravity):/u;
const CHAT_TARGET = /^(?!owner$)(?!claude:|codex:|copilot:|antigravity:).+/u;
const MIB = 1024 * 1024;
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

export function missingAgentBoardThreadMessage(threadId: string, count: number): string {
  return `no board thread ${threadId} on this board (threads: ${count})`;
}

export type AgentBoardCloseResult =
  | { ok: false; error: string }
  | { ok: true; event: AgentBoardEvent };

export async function closeAgentBoardThread(
  store: AgentBoardStore,
  threadId: string,
  from: AgentBoardEvent['from'],
): Promise<AgentBoardCloseResult> {
  const thread = store.readThread(threadId);
  if (!thread)
    return {
      ok: false,
      error: missingAgentBoardThreadMessage(threadId, store.readThreads().length),
    };
  if (thread.state === 'closed')
    return { ok: false, error: `thread ${threadId} is closed; start a new one` };
  return { ok: true, event: await store.append({ threadId, from, kind: 'close' }) };
}

function recentEvents(thread: AgentBoardThread | undefined, now: number): AgentBoardEvent[] {
  return (thread?.events ?? []).filter((event) => event.ts >= now - HOUR);
}

export async function postToAgentBoard(
  store: AgentBoardStore,
  input: AgentBoardPostInput,
  hooks: AgentBoardPostHooks = {},
): Promise<AgentBoardPostResult> {
  const { thread, body, to, from } = input;
  if (body.length > MAX_INBOUND_CHARS)
    return refusal(`body is ${body.length} characters; the limit is 16000`);
  const allEvents = store.readEvents();
  const threads = store.readThreads();
  if (thread && allEvents.some((event) => event.threadId === thread && event.board !== store.board))
    return refusal(`thread ${thread} belongs to another repository's board`);
  const existing = thread ? threads.find((item) => item.id === thread) : undefined;
  if (thread && !existing) return refusal(missingAgentBoardThreadMessage(thread, threads.length));
  if (existing?.state === 'closed') return refusal(`thread ${thread} is closed; start a new one`);
  const title = input.title === undefined ? undefined : cleanTitle(input.title);
  if (!thread && !title) return refusal('title is required to start a thread');
  if (to && (to === from.id || (from.kind === 'cli_agent' && to === from.name)))
    return refusal('to names yourself; leave it out or name another participant');
  if (!thread && threads.filter((item) => item.state === 'open').length >= 50)
    return refusal('this board has 50 open threads; close one first');
  const now = Date.now();
  const recent = recentEvents(existing, now);
  if (
    thread &&
    recent.filter((event) => event.kind === 'start' || event.kind === 'post').length >= 200
  )
    return refusal(`thread ${thread} has 200 posts in the last hour; wait or start a new thread`);
  const threadId = thread ?? randomUUID();
  const priorOwnerNotices = (existing?.events ?? []).filter(
    (event) => event.to === 'owner' && event.ts >= now - OWNER_WINDOW,
  );
  const recentChatWakes = recent.filter(
    (event) => event.to !== undefined && CHAT_TARGET.test(event.to),
  );
  const wakeLimited = Boolean(to && CHAT_TARGET.test(to) && recentChatWakes.length >= 20);
  const event = await store.append({
    threadId,
    from,
    kind: thread ? 'post' : 'start',
    ...(title ? { title } : {}),
    body,
    ...(to ? { to } : {}),
  });
  const resolvedTitle = title ?? existing?.title ?? '';
  let wake = '';
  if (wakeLimited) {
    wake = ' posted; not woken (wake limit for this thread)';
  } else if (to && CLI_TARGET.test(to)) {
    wake = ` ${to.split(':')[0]} is not pushed; it sees this with forge.sh board wait`;
  } else if (to === 'owner') {
    if (priorOwnerNotices.length === 0 && hooks.notifyOwner) {
      const notice = await hooks.notifyOwner(
        `Agent board: ${resolvedTitle} — ${from.name}: ${body.slice(0, 300)}`,
      );
      wake = notice.kind === 'queued' ? ' owner notified' : ` not notified (${notice.error})`;
    } else wake = ' owner notification rate limited';
  } else if (to && hooks.wake) {
    const text = `New post in board thread "${resolvedTitle}" (${threadId}) from ${from.name}. Read it with board_read (load_tool_group agents first if it is not loaded).`;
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
  return { ok: true, event, threadId, title: resolvedTitle, wake };
}

/** Test isolation for the process-wide once-per-start size warning. */
export function resetAgentBoardSizeWarningForTests(): void {
  sizeWarningSent = false;
}
