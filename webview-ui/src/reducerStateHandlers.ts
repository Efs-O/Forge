/**
 * The reducer handlers for state-only actions: remote status, activity view,
 * thinking display, and session sync. Moved out of `reducerActionHandlers.ts`
 * for the line limit; the reducer calls these in the same position, so the
 * state transitions are unchanged.
 */
import type { Action, State } from './reducer';
import { applySessionSync } from './sessionSyncReducer';

export function reduceRemoteStatus(
  state: State,
  action: Extract<Action, { type: 'REMOTE_STATUS' }>,
): State {
  return { ...state, remote: { transports: action.transports, paired: action.paired } };
}

export function reduceActivityView(
  state: State,
  action: Extract<Action, { type: 'ACTIVITY_VIEW' }>,
): State {
  return state.activityView === action.mode ? state : { ...state, activityView: action.mode };
}

export function reduceThinkingDisplay(
  state: State,
  action: Extract<Action, { type: 'THINKING_DISPLAY' }>,
): State {
  return state.thinkingDisplay === action.mode ? state : { ...state, thinkingDisplay: action.mode };
}

export function reduceSessionSync(
  state: State,
  action: Extract<Action, { type: 'SESSION_SYNC' }>,
): State {
  return applySessionSync(state, action);
}
