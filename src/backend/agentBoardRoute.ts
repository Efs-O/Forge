import type * as http from 'http';
import { sendJson } from './controlHttp';
import type { AgentRoutesDeps } from './agentRoutesDeps';
import { AgentRouteHttpError } from './agentRouteFields';
import { parseAgentSender } from './agentSenderParsing';
import type { AgentBoardEvent } from '../agentMesh/board/agentBoardStore';
import {
  missingAgentBoardThreadMessage,
  postToAgentBoard,
} from '../agentMesh/board/agentBoardPost';
import { renderThreadList, renderThreadPage } from '../agentMesh/board/agentBoardRead';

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
      const title = typeof fields['title'] === 'string' ? fields['title'] : undefined;
      const body = typeof fields['body'] === 'string' ? fields['body'] : '';
      if (!body) throw new AgentRouteHttpError(400, 'body is required');
      const target = typeof fields['to'] === 'string' ? fields['to'] : undefined;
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
          ...(deps.notifyOwner
            ? { notifyOwner: (text: string) => deps.notifyOwner!('agent-board', text) }
            : {}),
          wake: async (chatId, text) => {
            if (deps.chatClosed?.(chatId)) return `chat ${chatId} is closed; not woken`;
            if (!deps.holdsChat?.(chatId))
              return `chat ${chatId} is not open in any window; not woken`;
            if (!deps.deliverBoardWake) return 'not woken (chat delivery is unavailable)';
            await deps.deliverBoardWake(chatId, text);
            return 'woken';
          },
        },
      );
      if (!result.ok) throw new AgentRouteHttpError(400, result.error);
      return sendJson(res, 200, {
        seq: result.event.seq,
        threadId: result.threadId,
        wake: result.wake.trim() || 'not woken',
      });
    }
    if (route === '/agent/board/read') {
      if (req.method !== 'GET') throw new AgentRouteHttpError(405, 'GET only');
      const threadId = typeof fields['thread'] === 'string' ? fields['thread'] : undefined;
      const since = Number(fields['since_seq']);
      const budget = 24_000;
      if (!threadId)
        return sendJson(res, 200, { text: renderThreadList(store.readThreads(), budget) });
      const found = store.readThread(threadId);
      if (!found)
        return sendJson(res, 200, {
          text: missingAgentBoardThreadMessage(threadId, store.readThreads().length),
        });
      return sendJson(res, 200, {
        text: renderThreadPage(found, Number.isFinite(since) ? since : undefined, budget),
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
