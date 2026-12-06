import type { AgentBoardEvent, AgentBoardThread } from './agentBoardStore';
import { wrapUntrusted } from '../../tools/untrustedText';

function renderEventPrefix(event: AgentBoardEvent): string {
  return `[${event.seq}] ${new Date(event.ts).toISOString()} ${event.from.name}${event.kind === 'close' ? ' closed the thread' : ''}`;
}

function renderEvent(event: AgentBoardEvent, bodyText = event.body ?? ''): string {
  const body = bodyText ? wrapUntrusted(bodyText, `Board post by ${event.from.name}`) : '';
  return `${renderEventPrefix(event)}${body ? `\n${body}` : ''}`;
}

export function readPage(
  events: AgentBoardEvent[],
  since: number | undefined,
  budget: number,
  lastSequence = events.at(-1)?.seq ?? 0,
): string {
  const posts = events.filter((event) => event.kind === 'start' || event.kind === 'post');
  const footer = `last seq ${lastSequence}`;
  const remainingFor = (reservedLines: string[]): number =>
    Math.max(
      0,
      budget - footer.length - reservedLines.join('\n').length - (reservedLines.length ? 2 : 1),
    );
  const fit = (event: AgentBoardEvent, available: number, allowCut = true): string | undefined => {
    const full = renderEvent(event);
    if (full.length <= available) return full;
    if (!allowCut || event.body === undefined) return undefined;
    const prefix = renderEventPrefix(event);
    const marker = (omitted: number): string =>
      `[cut: ${omitted} more characters; read this post alone with since_seq:${event.seq - 1}]`;
    let low = 0;
    let high = event.body.length;
    let best: string | undefined;
    while (low <= high) {
      const count = Math.floor((low + high) / 2);
      const wrapped = `${prefix}\n${wrapUntrusted(`${event.body.slice(0, count)}${marker(event.body.length - count)}`, `Board post by ${event.from.name}`)}`;
      if (wrapped.length <= available) {
        best = wrapped;
        low = count + 1;
      } else high = count - 1;
    }
    return best;
  };
  const joinWithinBudget = (lines: string[]): string => {
    while (lines.length && [...lines, footer].join('\n').length > budget) lines.pop();
    return [...lines, footer].join('\n');
  };
  if (since === undefined) {
    const opening = posts[0];
    const lastPost = posts[posts.length - 1];
    const potentialHint =
      posts.length > 1 && lastPost
        ? `posts ${posts[1].seq}-${lastPost.seq} not shown; read them with since_seq:${posts[1].seq - 1}`
        : '';
    let openingLine = opening
      ? fit(opening, remainingFor(potentialHint ? [potentialHint] : []))
      : undefined;
    const candidates = posts.slice(1).reverse();
    const chosen: { event: AgentBoardEvent; line: string }[] = [];
    for (const event of candidates) {
      const selected = new Set(chosen.map(({ event: item }) => item.seq));
      const skipped = posts.slice(1).filter((item) => !selected.has(item.seq));
      const hint = skipped.length
        ? `posts ${skipped[0].seq}-${skipped[skipped.length - 1].seq} not shown; read them with since_seq:${skipped[0].seq - 1}`
        : '';
      const reserved = [
        ...(openingLine ? [openingLine] : []),
        ...(hint ? [hint] : []),
        ...chosen.map(({ line }) => line),
      ];
      const line = fit(event, remainingFor(reserved));
      if (!line) break;
      chosen.push({ event, line });
    }
    let selected = new Set(chosen.map(({ event }) => event.seq));
    let skipped = posts.slice(1).filter((event) => !selected.has(event.seq));
    let hint = skipped.length
      ? `posts ${skipped[0].seq}-${skipped[skipped.length - 1].seq} not shown; read them with since_seq:${skipped[0].seq - 1}`
      : '';
    while (
      chosen.length &&
      [
        ...(openingLine ? [openingLine] : []),
        ...(hint ? [hint] : []),
        ...chosen.map(({ line }) => line),
      ].join('\n').length +
        footer.length +
        (openingLine || hint || chosen.length ? 1 : 0) >
        budget
    ) {
      chosen.pop();
      selected = new Set(chosen.map(({ event }) => event.seq));
      skipped = posts.slice(1).filter((event) => !selected.has(event.seq));
      hint = skipped.length
        ? `posts ${skipped[0].seq}-${skipped[skipped.length - 1].seq} not shown; read them with since_seq:${skipped[0].seq - 1}`
        : '';
    }
    if (opening && !openingLine) openingLine = fit(opening, remainingFor(hint ? [hint] : []));
    return joinWithinBudget([
      ...(openingLine ? [openingLine] : []),
      ...(hint ? [hint] : []),
      ...chosen.reverse().map(({ line }) => line),
    ]);
  } else {
    const forward = posts.filter((event) => event.seq > since);
    let lastIncluded = since;
    const lines: string[] = [];
    for (const event of forward) {
      const reserveMore = `more after seq ${event.seq}`;
      const line = fit(event, remainingFor([...lines, reserveMore]), lines.length === 0);
      if (!line) {
        lines.push(`more after seq ${lastIncluded}`);
        break;
      }
      lines.push(line);
      lastIncluded = event.seq;
    }
    return joinWithinBudget(lines);
  }
}

/** Render newly received wait events with thread context and a resumable cursor. */
export function renderWaitPage(
  events: AgentBoardEvent[],
  threadsById: Map<string, AgentBoardThread>,
  budget: number,
  after = 0,
): string {
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  const renderGroups = (shown: AgentBoardEvent[]): string[] => {
    const groups = new Map<string, AgentBoardEvent[]>();
    for (const event of shown) {
      const group = groups.get(event.threadId) ?? [];
      group.push(event);
      groups.set(event.threadId, group);
    }
    return [...groups.entries()]
      .sort((a, b) => a[1][0].seq - b[1][0].seq)
      .map(([threadId, group]) => {
        const title = threadsById.get(threadId)?.title ?? threadId;
        return [
          `thread ${threadId} ${wrapUntrusted(title, 'Agent board thread title')}`,
          ...group.sort((a, b) => a.seq - b.seq).map((event) => renderEvent(event)),
        ].join('\n');
      });
  };
  const renderPage = (shown: AgentBoardEvent[], hasMore: boolean): string => {
    const lastShown = shown.reduce((last, event) => Math.max(last, event.seq), after);
    const lines = renderGroups(shown);
    if (hasMore) lines.push(`more after seq ${lastShown}`);
    lines.push(`last seq ${lastShown}`);
    return lines.join('\n');
  };

  const shown: AgentBoardEvent[] = [];
  for (const [index, event] of ordered.entries()) {
    const candidate = [...shown, event];
    const page = renderPage(candidate, candidate.length < ordered.length);
    if (page.length <= budget) {
      shown.push(event);
      continue;
    }
    if (!shown.length && event.body !== undefined) {
      // One oversized first event may be cut, while keeping its untrusted fence closed.
      const thread = threadsById.get(event.threadId);
      const heading = `thread ${event.threadId} ${wrapUntrusted(thread?.title ?? event.threadId, 'Agent board thread title')}`;
      const marker = index < ordered.length - 1 ? `more after seq ${event.seq}` : '';
      const footer = `last seq ${event.seq}`;
      const prefix = renderEventPrefix(event);
      const cutMarker = (omitted: number): string =>
        `[cut: ${omitted} more characters; read this post alone with since_seq:${event.seq - 1}]`;
      let low = 0;
      let high = event.body.length;
      let best = '';
      while (low <= high) {
        const count = Math.floor((low + high) / 2);
        const candidateBody = wrapUntrusted(
          `${event.body.slice(0, count)}${cutMarker(event.body.length - count)}`,
          `Board post by ${event.from.name}`,
        );
        const rendered = [
          heading,
          `${prefix}\n${candidateBody}`,
          ...(marker ? [marker] : []),
          footer,
        ].join('\n');
        if (rendered.length <= budget) {
          best = rendered;
          low = count + 1;
        } else high = count - 1;
      }
      if (best) return best;
    }
    break;
  }
  const result = renderPage(shown, shown.length < ordered.length);
  return result.length <= budget ? result : `last seq ${after}`;
}

export function renderThreadList(threads: AgentBoardThread[], budget: number): string {
  const lines: string[] = [];
  for (const item of threads) {
    const participants = [
      ...new Set(item.events.map((event) => `${event.from.name} (${event.from.id})`)),
    ].join(', ');
    const prefix = `${item.id}\t`;
    const suffix = `\t${item.state}\t${participants}\t${new Date(item.lastActivity).toISOString()}`;
    const availableTitle = budget - prefix.length - suffix.length;
    let low = 0;
    let high = item.title.length;
    let wrappedTitle = wrapUntrusted('', 'Agent board thread title');
    while (low <= high) {
      const count = Math.floor((low + high) / 2);
      const candidate = wrapUntrusted(item.title.slice(0, count), 'Agent board thread title');
      if (candidate.length <= availableTitle) {
        wrappedTitle = candidate;
        low = count + 1;
      } else high = count - 1;
    }
    const line = `${prefix}${wrappedTitle}${suffix}`;
    const combined = [...lines, line].join('\n');
    if (combined.length > budget) break;
    lines.push(line);
  }
  return lines.join('\n') || 'No board threads.';
}

export function renderThreadPage(
  thread: AgentBoardThread,
  since: number | undefined,
  budget: number,
): string {
  const footer = `last seq ${thread.events.at(-1)?.seq ?? 0}`;
  const maxHeading = Math.max(0, budget - footer.length - 2);
  let low = 0;
  let high = thread.title.length;
  let heading = wrapUntrusted('', 'Agent board thread title');
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    const candidate = wrapUntrusted(thread.title.slice(0, count), 'Agent board thread title');
    if (candidate.length <= maxHeading) {
      heading = candidate;
      low = count + 1;
    } else high = count - 1;
  }
  const page = readPage(thread.events, since, Math.max(0, budget - heading.length - 1));
  return `${heading}\n${page}`;
}
