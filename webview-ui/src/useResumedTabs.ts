import { useCallback, useEffect, useRef, useState } from 'react';
import type { State } from './appState';
import { dropStreamingResumed, resumedTabIds, type ResumedTabFacts } from './resumedTabs';

/**
 * Which open tabs read as "resumed", and clearing them.
 *
 * The set of resumed tabs is snapshotted once when the session hydrates, with
 * each tab's resume-time facts frozen alongside (see `resumedTabs.ts`) so the
 * marker keeps describing the resume instead of drifting to "just now". A tab
 * leaves the marker as soon as it starts streaming a turn or the owner sends to
 * it, so it cannot linger across turns of a chat that is actively in use.
 */
export function useResumedTabs(state: State) {
  const [resumedIds, setResumedIds] = useState<ReadonlyMap<string, ResumedTabFacts>>(
    () => new Map<string, ResumedTabFacts>(),
  );
  const resumedCaptured = useRef(false);
  const clearResumed = useCallback((convId: string) => {
    setResumedIds((current) => {
      if (!current.has(convId)) return current;
      const next = new Map(current);
      next.delete(convId);
      return next;
    });
  }, []);
  useEffect(() => {
    if (resumedCaptured.current || !state.sessionHydrated) return;
    resumedCaptured.current = true;
    setResumedIds(resumedTabIds(state.tabs, Date.now()));
  }, [state.sessionHydrated, state.tabs]);
  // A resumed conversation that starts working is no longer "just resumed":
  // drop its marker as soon as it streams, so it cannot linger across turns.
  useEffect(() => {
    setResumedIds((current) => dropStreamingResumed(current, state.streamingIds) ?? current);
  }, [state.streamingIds]);
  return { resumedIds, clearResumed };
}
