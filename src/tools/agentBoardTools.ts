import { z } from 'zod';
import { randomUUID } from 'crypto';
import { MAX_INBOUND_CHARS } from '../agentMesh/bus/busContent';
import { AgentBoardStore, type AgentBoardEvent } from '../agentMesh/board/agentBoardStore';
import type { RegisteredTool, ToolHandlerContext } from './ToolRegistry';
import { wrapUntrusted } from './untrustedText';
import { DEFAULT_TOOL_OUTPUT_LIMITS } from './toolOutputLimits';
import type { ForgeConfig } from '../config/types';

const postSchema = z
  .object({
    thread: z.string().optional(),
    title: z.string().optional(),
    body: z.string(),
    to: z.string().optional(),
  })
  .strict();
const readSchema = z
  .object({ thread: z.string().optional(), since_seq: z.number().int().nonnegative().optional() })
  .strict();
export const AGENT_BOARD_TOOLS = ['board_post', 'board_read'] as const;
export interface AgentBoardToolOptions {
  getStore: () => Promise<AgentBoardStore>;
  getConfig?: () => ForgeConfig;
  wake?: (target: string, text: string, context: ToolHandlerContext | undefined) => Promise<string>;
  notifyOwner?: (text: string) => Promise<{ kind: 'queued' } | { kind: 'refused'; error: string }>;
}
const enabled = (options: AgentBoardToolOptions): boolean =>
  options.getConfig?.().agent_bus?.enabled === true;
const compactTitle = (title: string): string =>
  // eslint-disable-next-line no-control-regex -- titles must be rendered on one line.
  title.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim();

function renderEvent(event: AgentBoardEvent): string {
  const body =
    event.body === undefined ? '' : wrapUntrusted(event.body, `Board post by ${event.from.name}`);
  return `[${event.seq}] ${new Date(event.ts).toISOString()} ${event.from.name}${event.kind === 'close' ? ' closed the thread' : ''}${body ? `\n${body}` : ''}`;
}

function readPage(events: AgentBoardEvent[], since: number | undefined, budget: number): string {
  const posts = events.filter((event) => event.kind === 'start' || event.kind === 'post');
  const last = events.at(-1)?.seq ?? 0;
  const footer = `last seq ${last}`;
  const lines: string[] = [];
  const skipReserve = since === undefined && posts.length > 1 ? 180 : 0;
  let remaining = Math.max(0, budget - footer.length - 1 - skipReserve);
  let hasContent = false;
  const fit = (event: AgentBoardEvent): string | undefined => {
    const line = renderEvent(event);
    if (line.length <= remaining) {
      remaining -= line.length + 1;
      hasContent = true;
      return line;
    }
    if (hasContent) return undefined;
    const marker = `[cut: ${line.length - remaining} more characters; read this post alone with since_seq:${event.seq - 1}]`;
    const cut = `${line.slice(0, Math.max(0, remaining - marker.length))}${marker}`;
    remaining = Math.max(0, remaining - cut.length - 1);
    hasContent = true;
    return cut;
  };
  if (since === undefined) {
    const opening = posts[0];
    if (opening) {
      const line = fit(opening);
      if (line) lines.push(line);
    }
    const newer = posts.slice(1).reverse();
    const chosen: { event: AgentBoardEvent; line: string }[] = [];
    for (const event of newer) {
      const line = fit(event);
      if (!line) break;
      chosen.push({ event, line });
    }
    const shown = new Set(chosen.map(({ event }) => event.seq));
    const skipped = posts.slice(1).filter((event) => !shown.has(event.seq));
    if (skipped.length) {
      const hint = `posts ${skipped[0]!.seq}-${skipped[skipped.length - 1]!.seq} not shown; read them with since_seq:${skipped[0]!.seq - 1}`;
      while (chosen.length && hint.length + 1 > remaining) {
        const removed = chosen.shift()!;
        remaining += removed.line.length + 1;
        shown.delete(removed.event.seq);
      }
      const stillSkipped = posts.slice(1).filter((event) => !shown.has(event.seq));
      if (stillSkipped.length)
        lines.push(
          `posts ${stillSkipped[0]!.seq}-${stillSkipped[stillSkipped.length - 1]!.seq} not shown; read them with since_seq:${stillSkipped[0]!.seq - 1}`,
        );
    }
    lines.push(...chosen.reverse().map(({ line }) => line));
  } else {
    const forward = posts.filter((event) => event.seq > since);
    let lastIncluded = since;
    for (const event of forward) {
      const line = fit(event);
      if (!line) {
        lines.push(`more after seq ${lastIncluded}`);
        break;
      }
      lines.push(line);
      lastIncluded = event.seq;
    }
  }
  return [...lines, footer].join('\n').slice(0, budget);
}

export function makeAgentBoardTools(options: AgentBoardToolOptions): RegisteredTool[] {
  const boardPost: RegisteredTool = {
    definition: {
      type: 'function',
      function: {
        name: 'board_post',
        description:
          'Post to an agent board thread or start one. Use to for a participant id, Forge chat id, or owner.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['body'],
          properties: {
            thread: { type: 'string', description: 'Existing thread id; omit to start a thread.' },
            title: {
              type: 'string',
              description: 'Single-line title required when starting a thread.',
            },
            body: { type: 'string', description: 'Text to post, up to 16000 characters.' },
            to: {
              type: 'string',
              description: 'Optional participant id, Forge chat id, or owner to notify.',
            },
          },
        },
      },
    },
    permission: 'delegate',
    autoApprove: true,
    reachesOut: 'cross_chat',
    advertise: () => enabled(options),
    handler: async (args, context) => {
      const store = await options.getStore();
      const { thread, title, body, to } = postSchema.parse(args);
      if (body.length > MAX_INBOUND_CHARS)
        return `body is ${body.length} characters; the limit is 16000`;
      const boardThreads = store.readThreads();
      const otherBoard =
        thread &&
        store
          .readEvents()
          .some((event) => event.threadId === thread && event.board !== store.board);
      if (otherBoard) return `thread ${thread} belongs to another repository's board`;
      const existing = thread ? boardThreads.find((item) => item.id === thread) : undefined;
      if (thread && !existing)
        return `no board thread ${thread} on this board (threads: ${boardThreads.length})`;
      if (existing?.state === 'closed') return `thread ${thread} is closed; start a new one`;
      if (!thread && !title) return 'title is required to start a thread';
      const senderId = context?.conversationId;
      const from = senderId
        ? { kind: 'forge_chat' as const, id: senderId, name: senderId }
        : { kind: 'cli_agent' as const, id: 'cli_agent:unknown', name: 'cli_agent' };
      if (to && to === from.id)
        return 'to names yourself; leave it out or name another participant';
      if (!thread && boardThreads.filter((item) => item.state === 'open').length >= 50)
        return 'this board has 50 open threads; close one first';
      const threadId = thread ?? randomUUID();
      const recent = (existing?.events ?? []).filter(
        (event) =>
          event.ts >= Date.now() - 3_600_000 && (event.kind === 'start' || event.kind === 'post'),
      );
      if (thread && recent.length >= 200)
        return `thread ${thread} has 200 posts in the last hour; wait or start a new thread`;
      const titleText = title === undefined ? undefined : compactTitle(title);
      const event = await store.append({
        threadId,
        from,
        kind: thread ? 'post' : 'start',
        ...(titleText ? { title: titleText } : {}),
        body,
        ...(to ? { to } : {}),
      });
      let wake = '';
      const recentWakes = (existing?.events ?? []).filter(
        (item) => item.to === to && item.ts >= Date.now() - 3_600_000,
      );
      if (to && to !== 'owner' && recentWakes.length >= 20) {
        wake = ' posted; not woken (wake limit for this thread)';
      } else if (to && /^(claude|codex|copilot|antigravity):/u.test(to)) {
        wake = ` ${to.split(':')[0]} is not pushed; it sees this with forge.sh board wait`;
      } else if (to === 'owner') {
        const ownerEvents =
          store
            .readThread(threadId)
            ?.events.filter((item) => item.to === 'owner' && item.ts >= Date.now() - 10 * 60_000) ??
          [];
        if (ownerEvents.length <= 1 && options.notifyOwner) {
          const notified = await options.notifyOwner(
            `Agent board: ${titleText ?? existing?.title ?? ''} — ${from.name}: ${body.slice(0, 300)}`,
          );
          wake =
            notified.kind === 'queued' ? ' owner notified' : ` not notified (${notified.error})`;
        } else wake = ' owner notification rate limited';
      } else if (to && options.wake) {
        wake = ` ${await options.wake(
          to,
          `New post in board thread "${titleText ?? existing?.title ?? ''}" (${threadId}) from ${from.name}. Read it with board_read (load_tool_group agents first if it is not loaded).`,
          context,
        )}`;
      }
      return `posted seq ${event.seq} in "${titleText ?? existing?.title ?? ''}" (${threadId})${wake}`;
    },
  };
  const boardRead: RegisteredTool = {
    definition: {
      type: 'function',
      function: {
        name: 'board_read',
        description: 'List agent board threads or read a thread. Use since_seq to page forward.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            thread: {
              type: 'string',
              description: 'Thread id to read; omit to list board threads.',
            },
            since_seq: {
              type: 'integer',
              minimum: 0,
              description: 'Return posts after this sequence, oldest first.',
            },
          },
        },
      },
    },
    permission: 'delegate',
    autoApprove: true,
    advertise: () => enabled(options),
    handler: async (args, context) => {
      const store = await options.getStore();
      const { thread, since_seq: since } = readSchema.parse(args);
      const budget =
        context?.outputLimits?.resultPageChars ?? DEFAULT_TOOL_OUTPUT_LIMITS.resultPageChars;
      if (!thread)
        return (
          store
            .readThreads()
            .map(
              (item) =>
                `${item.id}\t${wrapUntrusted(item.title, 'Agent board thread title')}\t${item.state}\t${[...new Set(item.events.map((event) => `${event.from.name} (${event.from.id})`))].join(', ')}\t${new Date(item.lastActivity).toISOString()}`,
            )
            .join('\n')
            .slice(0, budget) || 'No board threads.'
        );
      const found = store.readThread(thread);
      if (!found)
        return `no board thread ${thread} on this board (threads: ${store.readThreads().length})`;
      const heading = wrapUntrusted(found.title, 'Agent board thread title');
      return `${heading}\n${readPage(found.events, since, Math.max(0, budget - heading.length - 1))}`.slice(
        0,
        budget,
      );
    },
  };
  return [boardPost, boardRead];
}
