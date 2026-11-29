import { useCallback, useEffect, useRef } from 'react';
import type { Action, State } from '../appState';
import { selectNextSuggestion } from '../nextSuggestionState';

export interface NextSuggestionApi {
  /**
   * The hint for the chat the owner is typing into, if the host offered one.
   * Named as `InputRow`'s prop, because that is the only thing it feeds.
   */
  nextSuggestion: string | undefined;
  /** Forget it — typed over, sent, attached to, or accepted with Tab. */
  onNextSuggestionCleared: () => void;
}

/**
 * The composer's next-prompt hint, for the chat on screen and for no other.
 *
 * The hint itself lives in the reducer (`nextSuggestionState.ts`), keyed by
 * conversation, because it arrives on the turn's own `DONE` — which can land
 * while the owner is looking at a different tab. Keying is what keeps a
 * background chat's suggestion out of the box the owner is typing in; this hook
 * is what keeps it out of every box it was not written for:
 *
 * - switching tab forgets all of them. A hint written for the chat the owner
 *   left, or for a background chat whose turn ended while they were away, would
 *   otherwise appear in front of them as though it had just been suggested.
 * - `clear` is a no-op when nothing is stored, so typing into a box that was
 *   never offered a hint does not re-render the panel on every keystroke.
 *
 * Nothing here is persisted, so a reload shows no hint: the suggestion described
 * a turn that is already over.
 */
export function useNextSuggestion(
  state: State,
  dispatch: (action: Action) => void,
): NextSuggestionApi {
  const activeConversationId = state.activeConversationId;
  const suggestions = state.nextSuggestionById;
  const previousActiveId = useRef(activeConversationId);

  useEffect(() => {
    if (previousActiveId.current === activeConversationId) return;
    previousActiveId.current = activeConversationId;
    dispatch({ type: 'NEXT_SUGGESTION_CLEARED_ALL' });
  }, [activeConversationId, dispatch]);

  const onNextSuggestionCleared = useCallback(() => {
    if (!suggestions.has(activeConversationId)) return;
    dispatch({ type: 'NEXT_SUGGESTION_CLEARED', convId: activeConversationId });
  }, [activeConversationId, dispatch, suggestions]);

  return {
    nextSuggestion: selectNextSuggestion(state),
    onNextSuggestionCleared,
  };
}
