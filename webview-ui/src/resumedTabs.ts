import type { SessionTabMeta } from '../../src/sidebar/messageBridge';

/**
 * How stale a tab must be before reopening it is treated as resuming rather
 * than continuing. Long enough that closing the laptop over lunch does not
 * trigger the marker; short enough to catch the overnight case.
 */
export const RESUMED_AFTER_MS = 4 * 60 * 60 * 1000;

/**
 * The resume-time facts a marker reports. Captured when the tab is flagged, so
 * the note keeps describing the resume instead of drifting to "just now" as the
 * conversation carries on: `updatedAt` and the message count both move with any
 * later activity, and a live read turned "resumed · 5 hours ago" into the
 * self-contradictory "resumed · just now".
 */
export interface ResumedTabFacts {
  updatedAt: number;
  messageCount: number;
}

/**
 * Which tabs count as resumed, snapshotted once when the session hydrates, with
 * the facts frozen alongside so the note text stays honest too.
 *
 * Deliberately a snapshot, not a live read: `updatedAt` moves on any activity,
 * so recomputing per render would make the marker vanish mid-session and
 * reappear on unrelated syncs.
 */
export function resumedTabIds(tabs: SessionTabMeta[], now: number): Map<string, ResumedTabFacts> {
  const facts = new Map<string, ResumedTabFacts>();
  for (const tab of tabs) {
    if ((tab.messageCount ?? 0) <= 0) continue;
    if (now - tab.updatedAt > RESUMED_AFTER_MS) {
      facts.set(tab.id, { updatedAt: tab.updatedAt, messageCount: tab.messageCount ?? 0 });
    }
  }
  return facts;
}

/** The marker's text, or null when this tab is not a resumed one. */
export function resumedNoteFor(
  tab: SessionTabMeta | undefined,
  resumedFacts: ReadonlyMap<string, ResumedTabFacts>,
  relativeTime: (ts: number) => string,
): string | null {
  if (!tab) return null;
  const facts = resumedFacts.get(tab.id);
  if (!facts) return null;
  const count = facts.messageCount;
  return `resumed · ${relativeTime(facts.updatedAt)} · ${count} msg${count === 1 ? '' : 's'}`;
}

/**
 * Drops every resumed tab that has started streaming: a conversation that is
 * working is no longer "just resumed", and the marker must not linger across
 * its turns. Returns null when nothing changed, so the caller can keep the
 * current state object instead of forcing a re-render.
 */
export function dropStreamingResumed(
  facts: ReadonlyMap<string, ResumedTabFacts>,
  streamingIds: ReadonlySet<string>,
): Map<string, ResumedTabFacts> | null {
  let changed = false;
  const next = new Map(facts);
  for (const id of facts.keys()) {
    if (streamingIds.has(id)) {
      next.delete(id);
      changed = true;
    }
  }
  return changed ? next : null;
}
