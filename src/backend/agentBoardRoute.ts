import type * as http from 'http';
import { randomUUID } from 'crypto';
import { sendJson } from './controlHttp';
import type { AgentRoutesDeps } from './agentRoutesDeps';
import { AgentRouteHttpError } from './agentRouteFields';
import { parseAgentSender } from './agentSenderParsing';
import type { AgentBoardEvent } from '../agentMesh/board/agentBoardStore';
import { MAX_INBOUND_CHARS } from '../agentMesh/bus/busContent';

/** CLI-facing board endpoints. Owner writes remain panel-only and in-process. */
export async function handleAgentBoardRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  route: string,
  fields: Record<string, unknown>,
  deps: AgentRoutesDeps,
): Promise<void> {
  try {
    const sender = parseAgentSender(
      fields['sender'] ?? { kind: fields['kind'], sessionId: fields['sessionId'] },
    );
    if (!['claude', 'codex', 'copilot', 'antigravity'].includes(sender.kind)) {
      throw new AgentRouteHttpError(403, 'board routes require a CLI agent sender');
    }
    const cwd = typeof fields['cwd'] === 'string' ? fields['cwd'] : '';
    if (!cwd) throw new AgentRouteHttpError(400, 'cwd is required');
    const store = await deps.board!.forRoot(cwd);
    const from = {
      kind: 'cli_agent' as const,
      id: `${sender.kind}:${sender.sessionId}`,
      name: sender.kind,
    };
    if (route === '/agent/board/post') {
      if (req.method !== 'POST') throw new AgentRouteHttpError(405, 'POST only');
      const requestedThread = typeof fields['thread'] === 'string' ? fields['thread'] : undefined;
      const all = store.readEvents();
      const currentThreads = store.readThreads();
      if (
        requestedThread &&
        all.some((event) => event.threadId === requestedThread && event.board !== store.board)
      ) {
        throw new AgentRouteHttpError(
          400,
          `thread ${requestedThread} belongs to another repository's board`,
        );
      }
      const existing = requestedThread
        ? currentThreads.find((thread) => thread.id === requestedThread)
        : undefined;
      if (requestedThread && !existing)
        throw new AgentRouteHttpError(
          400,
          `no board thread ${requestedThread} on this board (threads: ${currentThreads.length})`,
        );
      if (existing?.state === 'closed')
        throw new AgentRouteHttpError(400, `thread ${requestedThread} is closed; start a new one`);
      const title =
        typeof fields['title'] === 'string'
          ? fields['title'].replace(/[\r\n\t]/gu, ' ').trim()
          : undefined;
      const body = typeof fields['body'] === 'string' ? fields['body'] : '';
      if (!body) throw new AgentRouteHttpError(400, 'body is required');
      if (body.length > MAX_INBOUND_CHARS)
        throw new AgentRouteHttpError(400, `body is ${body.length} characters; the limit is 16000`);
      if (!requestedThread && !title)
        throw new AgentRouteHttpError(400, 'title is required to start a thread');
      if (
        !requestedThread &&
        currentThreads.filter((thread) => thread.state === 'open').length >= 50
      )
        throw new AgentRouteHttpError(400, 'this board has 50 open threads; close one first');
      const threadId = requestedThread ?? randomUUID();
      const target = typeof fields['to'] === 'string' ? fields['to'] : undefined;
      if (target === from.id || target === from.name)
        throw new AgentRouteHttpError(
          400,
          'to names yourself; leave it out or name another participant',
        );
      const recentPosts = (existing?.events ?? []).filter(
        (event) =>
          event.ts >= Date.now() - 3_600_000 && (event.kind === 'start' || event.kind === 'post'),
      );
      if (requestedThread && recentPosts.length >= 200)
        throw new AgentRouteHttpError(
          400,
          `thread ${requestedThread} has 200 posts in the last hour; wait or start a new thread`,
        );
      const event = await store.append({
        threadId,
        from,
        kind: requestedThread ? 'post' : 'start',
        ...(title ? { title } : {}),
        body,
        ...(target ? { to: target } : {}),
      });
      let wake = 'not woken';
      if (target === 'owner') {
        const ownerNotices = (existing?.events ?? []).filter(
          (item) => item.to === 'owner' && item.ts >= Date.now() - 10 * 60_000,
        );
        if (ownerNotices.length === 0 && deps.notifyOwner) {
          const notice = await deps.notifyOwner(
            'agent-board',
            `Agent board: ${title ?? existing?.title ?? ''} — ${from.name}: ${body.slice(0, 300)}`,
          );
          wake = notice.kind === 'queued' ? 'owner notified' : `not notified (${notice.error})`;
        } else wake = 'owner notification rate limited';
      } else if (target && /^(claude|codex|copilot|antigravity):/u.test(target)) {
        wake = `${target.split(':')[0]} is not pushed; it sees this with forge.sh board wait`;
      } else if (target) {
        const recentWakes = (existing?.events ?? []).filter(
          (item) => item.to === target && item.ts >= Date.now() - 3_600_000,
        );
        if (recentWakes.length >= 20) wake = 'posted; not woken (wake limit for this thread)';
        else if (deps.chatClosed?.(target)) wake = `chat ${target} is closed; not woken`;
        else if (!deps.holdsChat?.(target))
          wake = `chat ${target} is not open in any window; not woken`;
        else {
          try {
            await deps.deliverBoardWake?.(
              target,
              `New post in board thread "${title ?? existing?.title ?? ''}" (${threadId}) from ${from.name}. Read it with board_read (load_tool_group agents first if it is not loaded).`,
            );
            wake = 'woken';
          } catch (error) {
            wake = `not woken (${error instanceof Error ? error.message : String(error)})`;
          }
        }
      }
      return sendJson(res, 200, { seq: event.seq, threadId, wake });
    }
    if (route === '/agent/board/read') {
      if (req.method !== 'GET') throw new AgentRouteHttpError(405, 'GET only');
      const threadId = typeof fields['thread'] === 'string' ? fields['thread'] : undefined;
      const since = Number(fields['since_seq']);
      const events = store
        .readEvents()
        .filter(
          (event) => event.board === store.board && (!threadId || event.threadId === threadId),
        );
      return sendJson(res, 200, {
        threads: threadId ? undefined : store.readThreads(),
        events: Number.isFinite(since) ? events.filter((event) => event.seq > since) : events,
      });
    }
    if (route === '/agent/board/wait-poll') {
      if (req.method !== 'GET') throw new AgentRouteHttpError(405, 'GET only');
      const threadId = typeof fields['thread'] === 'string' ? fields['thread'] : undefined;
      const own = store
        .readEvents()
        .filter(
          (event) =>
            event.board === store.board &&
            event.from.id === from.id &&
            (!threadId || event.threadId === threadId),
        );
      const suppliedAfter = Number(fields['after']);
      const after = Number.isFinite(suppliedAfter)
        ? suppliedAfter
        : own.length
          ? Math.max(...own.map((event) => event.seq))
          : Math.max(
              0,
              ...store
                .readEvents()
                .filter((event) => event.board === store.board)
                .map((event) => event.seq),
            );
      const events: AgentBoardEvent[] = store
        .readEvents()
        .filter(
          (event) =>
            event.board === store.board &&
            event.seq > after &&
            event.from.id !== from.id &&
            (!threadId || event.threadId === threadId),
        );
      return sendJson(res, 200, { events, after });
    }
    return sendJson(res, 404, { error: `no route for ${req.method ?? 'GET'} ${route}` });
  } catch (error) {
    const status = error instanceof AgentRouteHttpError ? error.status : 400;
    return sendJson(res, status, {
      error: error instanceof Error ? error.message : 'Agent board request failed.',
    });
  }
}
