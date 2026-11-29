/**
 * The next-prompt hint's place in webview state, kept out of `reducer.ts` so
 * the turn lifecycle stays readable and the hint's clearing rules have their own
 * test. The hint is memory-only: it is never written to disk and never restored,
 * because a suggestion describes the turn that just ended, and after a reload
 * that turn is history.
 */
import type { State } from './appState';

/** Forget one conversation's hint, or every one of them. */
export function withoutNextSuggestion(state: State, convId?: string): State {
  if (state.nextSuggestionById.size === 0) return state;
  if (convId !== undefined && !state.nextSuggestionById.has(convId)) return state;
  const next = new Map(state.nextSuggestionById);
  if (convId === undefined) next.clear();
  else next.delete(convId);
  return { ...state, nextSuggestionById: next };
}

/**
 * Record the suggestion the host sent with a turn's own `DONE`.
 *
 * Absent means forget: only the single `DONE` that ends an eligible turn
 * successfully carries a suggestion, so one without it also drops whatever hint
 * this conversation still held. A stale suggestion must never outlive the turn
 * that produced it, and the webview never derives a hint from answer text.
 */
export function applyNextSuggestion(
  state: State,
  convId: string,
  suggestion: string | undefined,
): State {
  if (convId !== state.activeConversationId) return withoutNextSuggestion(state, convId);
  const text = suggestion?.trim();
  if (!text) return withoutNextSuggestion(state, convId);
  if (state.nextSuggestionById.get(convId) === text) return state;
  return { ...state, nextSuggestionById: new Map(state.nextSuggestionById).set(convId, text) };
}

/** The hint for the conversation the owner is typing into, if any. */
export function selectNextSuggestion(state: State): string | undefined {
  return state.nextSuggestionById.get(state.activeConversationId);
}
