import type { Action, State } from './appState';
import { applyOlderRows, applyOlderRowsRequested } from './sessionSyncReducer';
import {
  reduceGenerationStarted,
  reduceNextSuggestionCleared,
  reduceNextSuggestionClearedAll,
  reduceUserSend,
  reduceMidTurnTell,
  reduceToken,
  reduceNotice,
  reduceReasoningToken,
  reduceDone,
  reduceError,
  reduceReady,
  reduceBackendStarting,
  reduceBackendDown,
  reduceModels,
  reduceVoiceState,
  reduceSetModel,
  reduceToolCallProgress,
  reduceToolActivity,
  reduceToolResult,
  reduceFileDiff,
  reduceCheckpointReady,
  reduceCheckpointDismissed,
  reduceClankerChanged,
} from './reducerActionHandlers';
import {
  reduceRemoteStatus,
  reduceActivityView,
  reduceThinkingDisplay,
  reduceSessionSync,
} from './reducerStateHandlers';
export function reducer(state: State, action: Action): State {
  const result =
    dispatchTurnSetup(state, action) ??
    dispatchMessageEntry(state, action) ??
    dispatchStreamContent(state, action) ??
    dispatchTurnEnd(state, action) ??
    dispatchBackend(state, action) ??
    dispatchModels(state, action) ??
    dispatchToolProgress(state, action) ??
    dispatchToolOutput(state, action) ??
    dispatchCheckpoint(state, action) ??
    dispatchSessionDisplay(state, action);
  // An action no group handles leaves the state as it was (the old switch default).
  return result ?? state;
}

function dispatchTurnSetup(state: State, action: Action): State | undefined {
  switch (action.type) {
    case 'GENERATION_STARTED':
      return reduceGenerationStarted(state, action);
    case 'NEXT_SUGGESTION_CLEARED':
      return reduceNextSuggestionCleared(state, action);
    case 'NEXT_SUGGESTION_CLEARED_ALL':
      return reduceNextSuggestionClearedAll(state, action);
  }
  return undefined;
}

function dispatchMessageEntry(state: State, action: Action): State | undefined {
  switch (action.type) {
    case 'USER_SEND':
      return reduceUserSend(state, action);
    case 'MID_TURN_TELL':
      return reduceMidTurnTell(state, action);
    case 'NOTICE':
      return reduceNotice(state, action);
  }
  return undefined;
}

function dispatchStreamContent(state: State, action: Action): State | undefined {
  switch (action.type) {
    case 'TOKEN':
      return reduceToken(state, action);
    case 'REASONING_TOKEN':
      return reduceReasoningToken(state, action);
  }
  return undefined;
}

function dispatchTurnEnd(state: State, action: Action): State | undefined {
  switch (action.type) {
    case 'DONE':
      return reduceDone(state, action);
    case 'ERROR':
      return reduceError(state, action);
  }
  return undefined;
}

function dispatchBackend(state: State, action: Action): State | undefined {
  switch (action.type) {
    case 'READY':
      return reduceReady(state, action);
    case 'BACKEND_STARTING':
      return reduceBackendStarting(state, action);
    case 'BACKEND_DOWN':
      return reduceBackendDown(state, action);
  }
  return undefined;
}

function dispatchModels(state: State, action: Action): State | undefined {
  switch (action.type) {
    case 'MODELS':
      return reduceModels(state, action);
    case 'VOICE_STATE':
      return reduceVoiceState(state, action);
    case 'SET_MODEL':
      return reduceSetModel(state, action);
  }
  return undefined;
}

function dispatchToolProgress(state: State, action: Action): State | undefined {
  switch (action.type) {
    case 'TOOL_CALL_PROGRESS':
      return reduceToolCallProgress(state, action);
    case 'TOOL_ACTIVITY':
      return reduceToolActivity(state, action);
  }
  return undefined;
}

function dispatchToolOutput(state: State, action: Action): State | undefined {
  switch (action.type) {
    case 'TOOL_RESULT':
      return reduceToolResult(state, action);
    case 'FILE_DIFF':
      return reduceFileDiff(state, action);
  }
  return undefined;
}

function dispatchCheckpoint(state: State, action: Action): State | undefined {
  switch (action.type) {
    case 'CHECKPOINT_READY':
      return reduceCheckpointReady(state, action);
    case 'CHECKPOINT_DISMISSED':
      return reduceCheckpointDismissed(state, action);
  }
  return undefined;
}

function dispatchSessionDisplay(state: State, action: Action): State | undefined {
  switch (action.type) {
    case 'CLANKER_CHANGED':
      return reduceClankerChanged(state, action);
    case 'REMOTE_STATUS':
      return reduceRemoteStatus(state, action);
    case 'ACTIVITY_VIEW':
      return reduceActivityView(state, action);
    case 'THINKING_DISPLAY':
      return reduceThinkingDisplay(state, action);
    case 'SESSION_SYNC':
      return reduceSessionSync(state, action);
    case 'OLDER_ROWS':
      return applyOlderRows(state, action);
    case 'OLDER_ROWS_REQUESTED':
      return applyOlderRowsRequested(state, action.conversationId);
  }
  return undefined;
}
