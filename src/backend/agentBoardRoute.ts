import type * as http from 'http';
import { sendJson } from './controlHttp';
import type { AgentRoutesDeps } from './agentRoutesDeps';
import { AgentRouteHttpError } from './agentRouteFields';
import { parseAgentSender } from './agentSenderParsing';
import {
  deliverGuardedBoardWake,
  agentBoardLookupMessage,
  lookupAgentBoardThread,
  postToAgentBoard,
} from '../agentMesh/board/agentBoardPost';
import {
  renderThreadList,
  renderThreadPage,
  renderWaitPage,
} from '../agentMesh/board/agentBoardRead';
import { arrayMax } from '../util/arrayMax';
import { logDetachedRejection } from '../util/detachedPromise';
import { getLogger } from '../util/logger';

/** What the board routes read: the store for the sender's workspace folder, the
 *  owner notice a post may queue, and the three chat checks that guard a wake.
 *  A slice of the one bag `AgentRoutes` holds, so a caller cannot hand this
 *  module a dependency it never touches. */
export type BoardRouteDeps = Pick<
  AgentRoutesDeps,
  'board' | 'chatClosed' | 'deliverBoardWake' | 'holdsChat' | 'notifyOwner'
>;

function optionalSequence(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/u.test(value))
    throw new AgentRouteHttpError(400, `${name} must be a non-negative integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed))
    throw new AgentRouteHttpError(400, `${name} must be a non-negative integer`);
  return parsed;
}

type BoardStore = Awaited<ReturnType<NonNullable<BoardRouteDeps['board']>['forRoot']>>;
type BoardSender = { kind: 'cli_agent'; id: string; name: string };

async function handleBoardPost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  fields: Record<string, unknown>,
  store: BoardStore,
  cwd: string,
  from: BoardSender,
  deps: BoardRouteDeps,
): Promise<void> {
  if (req.method !== 'POST') throw new AgentRouteHttpError(405, 'POST only');
  const requestedThread = typeof fields['thread'] === 'string' ? fields['thread'] : undefined;
  const title = typeof fields['title'] === 'string' ? fields['title'] : undefined;
  const body = typeof fields['body'] === 'string' ? fields['body'] : '';
  if (!body) throw new AgentRouteHttpError(400, 'body is required');
  const target = typeof fields['to'] === 'string' ? fields['to'] : undefined;
  const notifyOwner = deps.notifyOwner;
  const wakeCli = deps.board?.wakeCli?.({
    store,
    cwd,
    onNotice: (notice, threadId) => {
      logDetachedRejection(
        postToAgentBoard(store, {
          thread: threadId,
          body: notice,
          from: { kind: 'system', id: 'board', name: 'board' },
          to: from.id,
        }).then((posted) => {
          if (!posted.ok) {
            getLogger().warn(`[board] system notice post to ${threadId} refused: ${posted.error}`);
          }
        }),
        `board: append system notice to ${threadId}`,
      );
    },
  });
  const result = await postToAgentBoard(
    store,
    {
      ...(requestedThread ? { thread: requestedThread } : {}),
      ...(title !== undefined ? { title } : {}),
      body,
      ...(target ? { to: target } : {}),
      from,
    },
    {
      ...(notifyOwner ? { notifyOwner: (text: string) => notifyOwner('agent-board', text) } : {}),
      ...(wakeCli ? { wakeCli } : {}),
      wake: (chatId, text) =>
        deliverGuardedBoardWake(chatId, text, {
          isClosed: (id) => deps.chatClosed?.(id) === true,
          isHeld: (id) => deps.holdsChat?.(id) === true,
          deliver: async (id, wakeText) => {
            if (!deps.deliverBoardWake) throw new Error('chat delivery is unavailable');
            await deps.deliverBoardWake(id, wakeText);
          },
        }),
    },
  );
  if (!result.ok) throw new AgentRouteHttpError(400, result.error);
  return sendJson(res, 200, {
    seq: result.event.seq,
    threadId: result.threadId,
    wake: result.wake.trim() || 'not woken',
  });
}

function handleBoardRead(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  fields: Record<string, unknown>,
  store: BoardStore,
): void {
  if (req.method !== 'GET') throw new AgentRouteHttpError(405, 'GET only');
  const threadId = typeof fields['thread'] === 'string' ? fields['thread'] : undefined;
  const since = optionalSequence(fields['since_seq'], 'since_seq');
  const budget = 24_000;
  if (!threadId) return sendJson(res, 200, { text: renderThreadList(store.readThreads(), budget) });
  const lookup = lookupAgentBoardThread(store, threadId);
  if (lookup.kind !== 'found')
    return sendJson(res, 200, {
      text: agentBoardLookupMessage(lookup, threadId),
    });
  return sendJson(res, 200, {
    text: renderThreadPage(lookup.thread, since, budget),
  });
}

function handleBoardWaitPoll(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  fields: Record<string, unknown>,
  store: BoardStore,
  from: BoardSender,
): void {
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
  const suppliedAfter = optionalSequence(fields['after'], 'after');
  const after =
    suppliedAfter !== undefined
      ? suppliedAfter
      : own.length
        ? arrayMax(own.map((event) => event.seq))
        : Math.max(
            0,
            arrayMax(
              store
                .readEvents()
                .filter((event) => event.board === store.board)
                .map((event) => event.seq),
            ),
          );
  const events = store
    .readEvents()
    .filter(
      (event) =>
        event.board === store.board &&
        event.seq > after &&
        event.from.id !== from.id &&
        (!threadId || event.threadId === threadId),
    );
  const threadsById = new Map(store.readThreads().map((thread) => [thread.id, thread]));
  return sendJson(res, 200, {
    text: renderWaitPage(events, threadsById, 24_000, after),
    after,
    hasEvents: events.length > 0,
  });
}

/** CLI-facing board endpoints. Owner writes remain panel-only and in-process. */
export async function handleAgentBoardRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  route: string,
  fields: Record<string, unknown>,
  deps: BoardRouteDeps,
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
    const board = deps.board;
    if (!board) throw new Error('the agent board store is unavailable');
    const store = await board.forRoot(cwd);
    const from: BoardSender = {
      kind: 'cli_agent' as const,
      id: `${sender.kind}:${sender.sessionId}`,
      name: sender.kind,
    };
    if (route === '/agent/board/post') {
      return await handleBoardPost(req, res, fields, store, cwd, from, deps);
    }
    if (route === '/agent/board/read') return handleBoardRead(req, res, fields, store);
    if (route === '/agent/board/wait-poll') {
      return handleBoardWaitPoll(req, res, fields, store, from);
    }
    return sendJson(res, 404, { error: `no route for ${req.method ?? 'GET'} ${route}` });
  } catch (error) {
    const status = error instanceof AgentRouteHttpError ? error.status : 400;
    return sendJson(res, status, {
      error: error instanceof Error ? error.message : 'Agent board request failed.',
    });
  }
}
