import type { AgentBoardEvent, AgentBoardThread } from './agentBoardStore';
import { wrapUntrusted } from '../../tools/untrustedText';

function renderEvent(event: AgentBoardEvent): string {
  const body =
    event.body === undefined ? '' : wrapUntrusted(event.body, `Board post by ${event.from.name}`);
  return `[${event.seq}] ${new Date(event.ts).toISOString()} ${event.from.name}${event.kind === 'close' ? ' closed the thread' : ''}${body ? `\n${body}` : ''}`;
}

export function readPage(
  events: AgentBoardEvent[],
  since: number | undefined,
  budget: number,
): string {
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

export function renderThreadList(threads: AgentBoardThread[], budget: number): string {
  return (
    threads
      .map(
        (item) =>
          `${item.id}\t${wrapUntrusted(item.title, 'Agent board thread title')}\t${item.state}\t${[...new Set(item.events.map((event) => `${event.from.name} (${event.from.id})`))].join(', ')}\t${new Date(item.lastActivity).toISOString()}`,
      )
      .join('\n')
      .slice(0, budget) || 'No board threads.'
  );
}

export function renderThreadPage(
  thread: AgentBoardThread,
  since: number | undefined,
  budget: number,
): string {
  const heading = wrapUntrusted(thread.title, 'Agent board thread title');
  return `${heading}\n${readPage(thread.events, since, Math.max(0, budget - heading.length - 1))}`.slice(
    0,
    budget,
  );
}
