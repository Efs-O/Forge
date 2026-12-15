import { findPendingToolRow, mkId } from './messageOps';
import { withoutCall, withoutConversation, withProgress } from './pendingToolCalls';
import type { Action, State } from './appState';
import { applySessionSync } from './sessionSyncReducer';
import { applyNextSuggestion, withoutNextSuggestion } from './nextSuggestionState';
import {
  appendToConv,
  clearRecoveredBackendStartErrors,
  elapsedSuffix,
  resolveConvId,
  sealReasoningSpan,
  updateLastInConv,
  withoutId,
  withoutKey,
} from './reducerActionHelpers';

export function reduceGenerationStarted(
  state: State,
  action: Extract<Action, { type: 'GENERATION_STARTED' }>,
): State {
  {
    const cid = resolveConvId(state, action.convId);
    // A new turn drops the hint immediately, not at its first token: the
    // composer must stop offering a next message for the turn that just
    // finished while this one is already running.
    return withoutNextSuggestion(
      {
        ...state,
        streamingIds: new Set([...state.streamingIds, cid]),
        generatingIds: new Set([...state.generatingIds, cid]),
      },
      cid,
    );
  }
}

export function reduceNextSuggestionCleared(
  state: State,
  action: Extract<Action, { type: 'NEXT_SUGGESTION_CLEARED' }>,
): State {
  return withoutNextSuggestion(state, resolveConvId(state, action.convId));
}

export function reduceNextSuggestionClearedAll(
  state: State,
  _action: Extract<Action, { type: 'NEXT_SUGGESTION_CLEARED_ALL' }>,
): State {
  return withoutNextSuggestion(state);
}

export function reduceUserSend(
  state: State,
  action: Extract<Action, { type: 'USER_SEND' }>,
): State {
  {
    const cid = resolveConvId(state, action.convId);
    const existing = state.messagesById[cid] ?? [];
    const last = existing[existing.length - 1];
    // Strip stale diff cards and trailing empty assistant placeholder from previous turn
    const base = existing
      .filter((m) => m.role !== 'diff')
      // A new prompt is an explicit retry or a model switch. The previous
      // provider failure remains useful until then, but must not look like
      // it is being replayed by the newly selected model.
      .filter((m) => m.role !== 'error')
      .filter(
        (m, _i, arr) => !(m.role === 'assistant' && m.content === '' && m === arr[arr.length - 1]),
      );
    void last;
    return {
      ...state,
      streamingIds: new Set([...state.streamingIds, cid]),
      generatingIds: new Set([...state.generatingIds, cid]),
      checkpointPendingIds: withoutId(state.checkpointPendingIds, cid),
      messagesById: {
        ...state.messagesById,
        [cid]: [
          ...base,
          {
            id: mkId(),
            role: 'user',
            content: action.text,
            createdAt: action.createdAt ?? Date.now(),
            ...(action.sender ? { agentSender: action.sender } : {}),
            ...(action.attachments?.length ? { attachments: action.attachments } : {}),
          },
        ],
      },
    };
  }
}

export function reduceMidTurnTell(
  state: State,
  action: Extract<Action, { type: 'MID_TURN_TELL' }>,
): State {
  {
    // Inline in the running turn; the next round's tokens open a new bubble.
    const cid = resolveConvId(state, action.convId);
    return appendToConv(state, cid, {
      id: mkId(),
      role: 'user',
      content: action.text,
      createdAt: action.createdAt ?? Date.now(),
      midTurn: true,
    });
  }
}

export function reduceToken(state: State, action: Extract<Action, { type: 'TOKEN' }>): State {
  {
    const cid = resolveConvId(state, action.convId);
    const existing = state.messagesById[cid] ?? [];
    const last = existing[existing.length - 1];
    // The final round commonly streams reasoning before answer text. Keep
    // that reasoning as its own Thinking row instead of converting it into
    // a normal assistant bubble (which does not render `reasoning`).
    if (last?.role === 'assistant' && last.content === '' && last.reasoning) {
      // The answer starting ends the thinking row it follows: unsealed, that
      // row's live timer counted on for the rest of the turn.
      return appendToConv(sealReasoningSpan(state, cid), cid, {
        id: mkId(),
        role: 'assistant',
        content: action.text,
        createdAt: action.createdAt ?? Date.now(),
      });
    }
    if (last?.role === 'assistant') {
      return updateLastInConv(state, cid, (m) => ({
        ...m,
        content: m.content + action.text,
        // Prose starting is the end of the reasoning phase. Stamped once:
        // every later token would otherwise re-measure to "now".
        ...(m.reasoningStartedAt !== undefined && m.reasoningMs === undefined
          ? { reasoningMs: Date.now() - m.reasoningStartedAt }
          : {}),
      }));
    }
    return appendToConv(state, cid, {
      id: mkId(),
      role: 'assistant',
      content: action.text,
      createdAt: action.createdAt ?? Date.now(),
    });
  }
}

export function reduceNotice(state: State, action: Extract<Action, { type: 'NOTICE' }>): State {
  {
    const cid = resolveConvId(state, action.convId);
    return appendToConv(state, cid, {
      id: mkId(),
      role: 'system',
      content: action.message,
      ...(action.preformatted ? { preformatted: true } : {}),
    });
  }
}

export function reduceReasoningToken(
  state: State,
  action: Extract<Action, { type: 'REASONING_TOKEN' }>,
): State {
  {
    const cid = resolveConvId(state, action.convId);
    const existing = state.messagesById[cid] ?? [];
    const last = existing[existing.length - 1];
    if (last?.role === 'assistant') {
      return updateLastInConv(state, cid, (m) => ({
        ...m,
        reasoning: (m.reasoning ?? '') + action.text,
        reasoningStartedAt: m.reasoningStartedAt ?? Date.now(),
        createdAt: m.createdAt ?? action.createdAt ?? Date.now(),
      }));
    }
    return appendToConv(state, cid, {
      id: mkId(),
      role: 'assistant',
      content: '',
      reasoning: action.text,
      createdAt: action.createdAt ?? Date.now(),
      reasoningStartedAt: Date.now(),
    });
  }
}

export function reduceDone(state: State, action: Extract<Action, { type: 'DONE' }>): State {
  {
    const cid = resolveConvId(state, action.convId);
    const newStreaming = new Set(state.streamingIds);
    const newGenerating = new Set(state.generatingIds);
    newStreaming.delete(cid);
    newGenerating.delete(cid);
    // A turn that ends on reasoning alone - cancelled, or cut off by the
    // output budget - still gets its span closed here rather than left open.
    const ended: State = {
      ...sealReasoningSpan(state, cid),
      streamingIds: newStreaming,
      generatingIds: newGenerating,
      pendingToolCallsById: withoutConversation(state.pendingToolCallsById, cid),
    };
    // A stopped turn otherwise ends on whatever bubble was last, which reads
    // as a hang. Live only: a reload rebuilds rows from history without it.
    // Only this turn's own successful `DONE` can carry a suggestion, and a
    // `DONE` without one forgets any hint this chat still held.
    const withHint = applyNextSuggestion(ended, cid, action.nextSuggestion);
    return action.finishReason === 'cancelled' && state.streamingIds.has(cid)
      ? appendToConv(withHint, cid, { id: mkId(), role: 'system', content: 'Stopped.' })
      : withHint;
  }
}

export function reduceError(state: State, action: Extract<Action, { type: 'ERROR' }>): State {
  {
    const cid = resolveConvId(state, action.convId);
    const newStreaming = new Set(state.streamingIds);
    const newGenerating = new Set(state.generatingIds);
    newStreaming.delete(cid);
    newGenerating.delete(cid);
    // Seal like DONE: an open span would keep its live timer counting forever.
    return appendToConv(
      {
        ...sealReasoningSpan(state, cid),
        streamingIds: newStreaming,
        generatingIds: newGenerating,
        pendingToolCallsById: withoutConversation(state.pendingToolCallsById, cid),
      },
      cid,
      { id: mkId(), role: 'error', content: action.message },
    );
  }
}

export function reduceReady(state: State, action: Extract<Action, { type: 'READY' }>): State {
  {
    const cid = resolveConvId(state, action.convId);
    // The flag flips either way — it drives the composer placeholder and the
    // recovered-error sweep, neither of which depends on a row being shown.
    const next: State = {
      ...clearRecoveredBackendStartErrors(state, cid),
      backendReady: true,
      backendStartRowIds: withoutKey(state.backendStartRowIds, cid),
    };
    const start = state.backendStartRowIds.get(cid);
    if (start === undefined) return next;
    // Rewrite the announcement rather than answering it. The pair used to
    // accumulate, leaving "Starting backend, please wait…" in the transcript
    // forever above a "Backend ready." that had made it untrue.
    const content = `Backend ready${elapsedSuffix(Date.now() - start.startedAt)}`;
    return {
      ...next,
      messagesById: {
        ...next.messagesById,
        [cid]: (next.messagesById[cid] ?? []).map((row) =>
          row.id === start.id ? { ...row, content } : row,
        ),
      },
    };
  }
}

export function reduceBackendStarting(
  state: State,
  action: Extract<Action, { type: 'BACKEND_STARTING' }>,
): State {
  {
    const cid = resolveConvId(state, action.convId);
    const rowId = mkId();
    return appendToConv(
      {
        ...state,
        backendReady: false,
        backendStartRowIds: new Map(state.backendStartRowIds).set(cid, {
          id: rowId,
          startedAt: Date.now(),
        }),
      },
      cid,
      { id: rowId, role: 'system', content: action.message },
    );
  }
}

export function reduceBackendDown(
  state: State,
  action: Extract<Action, { type: 'BACKEND_DOWN' }>,
): State {
  {
    const cid = resolveConvId(state, action.convId);
    const newStreaming = new Set(state.streamingIds);
    const newGenerating = new Set(state.generatingIds);
    newStreaming.delete(cid);
    newGenerating.delete(cid);
    return appendToConv(
      {
        ...state,
        streamingIds: newStreaming,
        generatingIds: newGenerating,
        backendReady: false,
        // The failure row is the answer to the announcement; a later READY
        // must not also reply to it.
        backendStartRowIds: withoutKey(state.backendStartRowIds, cid),
      },
      cid,
      { id: mkId(), role: 'error', content: action.message },
    );
  }
}

export function reduceModels(state: State, action: Extract<Action, { type: 'MODELS' }>): State {
  // The mic button's visibility and gesture ride this message; a config refresh
  // re-posts it, so an absent flag turns the button off and a new mode follows.
  return {
    ...state,
    models: action.models,
    activeModel: action.active,
    voiceEnabled: action.voiceEnabled ?? false,
    voiceMode: action.voiceMode ?? 'hold',
  };
}

export function reduceVoiceState(
  state: State,
  action: Extract<Action, { type: 'VOICE_STATE' }>,
): State {
  // A fresh entry replaces the old one wholesale, so an `error` is cleared by
  // the next message for that conversation (AC8: an error clears the UI).
  const voiceStateById = new Map(state.voiceStateById);
  voiceStateById.set(action.conversationId, {
    state: action.state,
    ...(action.error !== undefined ? { error: action.error } : {}),
  });
  return { ...state, voiceStateById };
}

export function reduceSetModel(
  state: State,
  action: Extract<Action, { type: 'SET_MODEL' }>,
): State {
  return { ...state, activeModel: action.name };
}

export function reduceToolCallProgress(
  state: State,
  action: Extract<Action, { type: 'TOOL_CALL_PROGRESS' }>,
): State {
  {
    const cid = resolveConvId(state, action.convId);
    // Writing a call's arguments ends the thinking before it.
    const sealed = sealReasoningSpan(state, cid);
    const { index, toolCallId, toolName, target, tokens } = action;
    const call = {
      index,
      toolName,
      tokens,
      startedAt: Date.now(),
      ...(toolCallId ? { toolCallId } : {}),
    };
    return {
      ...sealed,
      pendingToolCallsById: withProgress(sealed.pendingToolCallsById, cid, {
        ...call,
        ...(target ? { target } : {}),
      }),
    };
  }
}

export function reduceToolActivity(
  state: State,
  action: Extract<Action, { type: 'TOOL_ACTIVITY' }>,
): State {
  {
    const cid = resolveConvId(state, action.convId);
    const landed: State = {
      ...sealReasoningSpan(state, cid),
      pendingToolCallsById: withoutCall(state.pendingToolCallsById, cid, action.toolCallId),
    };
    return appendToConv(landed, cid, {
      id: mkId(),
      role: 'tool' as const,
      content: action.detail ? `${action.toolName} → ${action.detail}` : action.toolName,
      toolName: action.toolName,
      toolStartedAt: Date.now(),
      ...(action.detail ? { toolDetail: action.detail } : {}),
      ...(action.detail ? { toolTarget: action.detail } : {}),
      ...(action.toolCallId ? { toolCallId: action.toolCallId } : {}),
    });
  }
}

export function reduceToolResult(
  state: State,
  action: Extract<Action, { type: 'TOOL_RESULT' }>,
): State {
  {
    const cid = resolveConvId(state, action.convId);
    const existing = state.messagesById[cid] ?? [];
    const filled = {
      toolResult: action.text,
      toolResultTotal: action.totalChars,
      ...(action.questionRecord ? { questionRecord: action.questionRecord } : {}),
      ...(action.filePath ? { toolFilePath: action.filePath } : {}),
      ...(action.isError ? { toolIsError: true } : {}),
    };
    // Upgrade the pending activity row for this call rather than adding a
    // second row — one line per tool call, gaining its result when it lands.
    const pending = findPendingToolRow(existing, action.toolName, action.toolCallId);
    if (pending >= 0) {
      const updated = [...existing];
      const startedAt = existing[pending].toolStartedAt;
      updated[pending] = {
        ...existing[pending],
        content: `${action.toolName} → ${action.label}`,
        ...(existing[pending].toolDetail !== undefined
          ? { toolDetail: existing[pending].toolDetail }
          : {}),
        // Only the announce/return pair can be timed. A result arriving with
        // no activity row before it (the fallback branch below) is a call
        // Forge never saw start, so it gets no duration rather than a wrong one.
        ...(startedAt !== undefined ? { toolMs: Date.now() - startedAt } : {}),
        ...filled,
      };
      return { ...state, messagesById: { ...state.messagesById, [cid]: updated } };
    }
    return appendToConv(state, cid, {
      id: mkId(),
      role: 'tool' as const,
      content: `${action.toolName} → ${action.label}`,
      toolName: action.toolName,
      ...(action.toolCallId ? { toolCallId: action.toolCallId } : {}),
      ...filled,
    });
  }
}

export function reduceFileDiff(
  state: State,
  action: Extract<Action, { type: 'FILE_DIFF' }>,
): State {
  {
    const cid = resolveConvId(state, action.convId);
    return appendToConv(state, cid, {
      id: mkId(),
      role: 'diff' as const,
      content: action.filePath,
      ...(action.toolCallId ? { toolCallId: action.toolCallId } : {}),
      diffHunks: action.hunks,
      diffIsNew: action.isNew,
      diffIsDeleted: action.isDeleted,
    });
  }
}

export function reduceCheckpointReady(
  state: State,
  action: Extract<Action, { type: 'CHECKPOINT_READY' }>,
): State {
  {
    const cid = resolveConvId(state, action.convId);
    return {
      ...state,
      checkpointPendingIds: new Set([...state.checkpointPendingIds, cid]),
      checkpointStatsById: new Map(state.checkpointStatsById).set(cid, action.stats),
    };
  }
}

export function reduceCheckpointDismissed(
  state: State,
  action: Extract<Action, { type: 'CHECKPOINT_DISMISSED' }>,
): State {
  {
    const cid = resolveConvId(state, action.convId);
    return { ...state, checkpointPendingIds: withoutId(state.checkpointPendingIds, cid) };
  }
}

export function reduceClankerChanged(
  state: State,
  action: Extract<Action, { type: 'CLANKER_CHANGED' }>,
): State {
  {
    const flags = new Map(state.clankerByConversationId);
    // Only an armed chat takes an entry, so an off message is a delete: a chat
    // shown as armed before a reload must not stay shown that way when the host
    // posts its state again as off.
    if (action.enabled) flags.set(action.conversationId, true);
    else flags.delete(action.conversationId);
    return { ...state, clankerByConversationId: flags };
  }
}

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
