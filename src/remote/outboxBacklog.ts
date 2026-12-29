/**
 * The unlock-backlog helpers the outbox delivery loop builds from: which
 * held items to coalesce when a chat's queue is over the cap, and the capped
 * summary text the loop sends for them. Moved out of `RemoteOutboxDelivery.ts`
 * for its line limit; the class keeps the delivery loop itself.
 */
import type { RemoteRequestStore } from './RemoteRequestStore';

export function coalesceBacklog(
  items: ReturnType<RemoteRequestStore['pendingOutbox']>,
  maximum: number,
): {
  coalesced: typeof items;
  deliverable: typeof items;
} {
  const persistent = items.filter((item) => !item.ephemeral);
  const retainedIds = new Set(
    persistent.filter((item) => item.media || item.telegramReply).map((item) => item.id),
  );
  const textItems = persistent.filter((item) => !item.media && !item.telegramReply);
  const recentTextIds = new Set(textItems.slice(-maximum).map((item) => item.id));
  const deliverableIds = new Set([...retainedIds, ...recentTextIds]);
  return {
    coalesced: [
      ...items.filter((item) => item.ephemeral),
      ...textItems.filter((item) => !recentTextIds.has(item.id)),
    ],
    deliverable: persistent.filter((item) => deliverableIds.has(item.id)),
  };
}

export function formatBacklogSummary(
  coalesced: ReturnType<RemoteRequestStore['pendingOutbox']>,
  followCount: number,
  maximumChars: number,
): string {
  const lines = coalesced.map(
    (item) => `${formatOutboxTime(item.updatedAt)} · ${firstLine(item.text, 80)}`,
  );
  const header = `Forge: ${coalesced.length} earlier messages were held back. The last ${followCount} follow in full. Earlier ones:`;
  let text = header;
  for (let index = 0; index < lines.length; index += 1) {
    const candidate = `${text}\n${lines[index]}`;
    const hasMore = index < lines.length - 1;
    const suffix = hasMore ? `\n… and ${lines.length - index - 1} more` : '';
    if (candidate.length + suffix.length > maximumChars) {
      return appendSummaryRemainder(text, lines.length - index, maximumChars);
    }
    text = candidate;
  }
  return text.length <= maximumChars ? text : text.slice(0, maximumChars);
}

function appendSummaryRemainder(text: string, remaining: number, maximumChars: number): string {
  const suffix = `… and ${remaining} more`;
  const prefixLength = Math.max(0, maximumChars - suffix.length - 1);
  return `${text.slice(0, prefixLength).trimEnd()}\n${suffix}`.slice(0, maximumChars);
}

function firstLine(text: string, maximum: number): string {
  const first = text.split(/\r?\n/, 1)[0] ?? '';
  return first.length > maximum ? `${first.slice(0, maximum - 1)}…` : first;
}

function formatOutboxTime(timestamp: number): string {
  const date = new Date(timestamp);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}
