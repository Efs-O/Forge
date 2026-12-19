import { describe, expect, it } from 'vitest';
import type { SessionTabMeta } from '../../src/sidebar/messageBridge';
import {
  RESUMED_AFTER_MS,
  dropStreamingResumed,
  resumedNoteFor,
  resumedTabIds,
  type ResumedTabFacts,
} from '../../webview-ui/src/resumedTabs';

const NOW = 1_800_000_000_000;

function tab(over: Partial<SessionTabMeta> & { id: string }): SessionTabMeta {
  return { title: 't', createdAt: 0, updatedAt: NOW, messageCount: 5, ...over };
}

function facts(entries: Array<[string, ResumedTabFacts]>): Map<string, ResumedTabFacts> {
  return new Map(entries);
}

describe('resumedTabIds', () => {
  it('leaves a freshly used tab alone', () => {
    const ids = resumedTabIds([tab({ id: 'a', updatedAt: NOW - 60_000 })], NOW);
    expect(ids.has('a')).toBe(false);
  });

  it('marks a stale tab that has messages', () => {
    const ids = resumedTabIds([tab({ id: 'a', updatedAt: NOW - RESUMED_AFTER_MS - 1 })], NOW);
    expect(ids.has('a')).toBe(true);
  });

  it('never marks an empty tab, however old', () => {
    // Nothing to resume: the marker would sit alone above the composer.
    const ids = resumedTabIds(
      [tab({ id: 'a', updatedAt: NOW - RESUMED_AFTER_MS * 100, messageCount: 0 })],
      NOW,
    );
    expect(ids.has('a')).toBe(false);
  });

  it('treats exactly the threshold as not yet resumed', () => {
    const ids = resumedTabIds([tab({ id: 'a', updatedAt: NOW - RESUMED_AFTER_MS })], NOW);
    expect(ids.has('a')).toBe(false);
  });

  it('freezes the resume-time facts alongside the id', () => {
    const staleAt = NOW - RESUMED_AFTER_MS - 1;
    const frozen = resumedTabIds([tab({ id: 'a', updatedAt: staleAt, messageCount: 7 })], NOW);
    expect(frozen.get('a')).toEqual({ updatedAt: staleAt, messageCount: 7 });
  });
});

describe('resumedNoteFor', () => {
  const relative = (): string => '3 days ago';

  it('describes the tab from its frozen resume-time facts', () => {
    expect(
      resumedNoteFor(
        tab({ id: 'a' }),
        facts([['a', { updatedAt: NOW, messageCount: 12 }]]),
        relative,
      ),
    ).toBe('resumed · 3 days ago · 12 msgs');
  });

  it('singularises a one-message tab', () => {
    expect(
      resumedNoteFor(
        tab({ id: 'a' }),
        facts([['a', { updatedAt: NOW, messageCount: 1 }]]),
        relative,
      ),
    ).toBe('resumed · 3 days ago · 1 msg');
  });

  it('returns null for a tab outside the set, and for no tab at all', () => {
    const frozen = facts([['a', { updatedAt: NOW, messageCount: 5 }]]);
    expect(resumedNoteFor(tab({ id: 'b' }), frozen, relative)).toBeNull();
    expect(resumedNoteFor(undefined, frozen, relative)).toBeNull();
  });

  it('reports the frozen resume-time staleness, not the live one', () => {
    // The regression this marker had: the flag is a hydration snapshot, but the
    // note read the live tab, so once the chat carried on the text degraded to
    // the self-contradictory "resumed · just now" while the count kept growing.
    const resumeAt = NOW - RESUMED_AFTER_MS - 3_600_000;
    const frozen = facts([['a', { updatedAt: resumeAt, messageCount: 2100 }]]);
    const liveTab = tab({ id: 'a', updatedAt: NOW, messageCount: 2179 });
    const rel = (ts: number): string => (ts === resumeAt ? '5 hours ago' : 'just now');
    expect(resumedNoteFor(liveTab, frozen, rel)).toBe('resumed · 5 hours ago · 2100 msgs');
  });
});

describe('dropStreamingResumed', () => {
  it('drops a resumed tab that has started streaming', () => {
    const frozen = facts([['a', { updatedAt: NOW, messageCount: 5 }]]);
    const dropped = dropStreamingResumed(frozen, new Set(['a']));
    expect(dropped).not.toBeNull();
    expect(dropped?.has('a')).toBe(false);
  });

  it('signals no change when no resumed tab is streaming', () => {
    const frozen = facts([['a', { updatedAt: NOW, messageCount: 5 }]]);
    expect(dropStreamingResumed(frozen, new Set(['b']))).toBeNull();
    expect(dropStreamingResumed(frozen, new Set())).toBeNull();
  });
});
