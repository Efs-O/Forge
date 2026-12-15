import type { HostToWebview } from '../../src/sidebar/messageBridge';
import type { Action } from './appState';
import { toMessageAttachments } from './components/useAttachments';

type UserPromptMsg = Extract<HostToWebview, { type: 'userPrompt' }>;

const TURN_MESSAGE_TYPES: readonly HostToWebview['type'][] = [
  'generationStarted',
  'token',
  'notice',
  'reasoningToken',
  'done',
];
const TOOL_MESSAGE_TYPES: readonly HostToWebview['type'][] = [
  'toolCallProgress',
  'toolActivity',
  'toolResult',
  'fileDiff',
];
const LIFECYCLE_MESSAGE_TYPES: readonly HostToWebview['type'][] = [
  'error',
  'ready',
  'backendStarting',
  'backendDown',
  'models',
  'voiceState',
  'checkpointReady',
  'checkpointDismissed',
];
const DISPLAY_MESSAGE_TYPES: readonly HostToWebview['type'][] = [
  'clankerChanged',
  'remoteStatus',
  'activityView',
  'thinkingDisplay',
];

/** Maps an addressed host prompt. A missing runtime id must never fall back to the active chat. */
export function hostUserPromptToAction(msg: UserPromptMsg): Action | undefined {
  if (!msg.conversationId) return undefined;
  if (msg.midTurn) {
    return {
      type: 'MID_TURN_TELL',
      text: msg.text,
      ...(msg.createdAt !== undefined ? { createdAt: msg.createdAt } : {}),
      convId: msg.conversationId,
    };
  }
  return {
    type: 'USER_SEND',
    text: msg.text,
    ...(msg.createdAt !== undefined ? { createdAt: msg.createdAt } : {}),
    convId: msg.conversationId,
    ...(msg.sender ? { sender: msg.sender } : {}),
    ...(msg.attachments?.length ? { attachments: toMessageAttachments(msg.attachments) } : {}),
  };
}

/**
 * Host messages that map one-to-one onto a reducer action. Returns `undefined`
 * for every message App handles itself (local state, side effects, or ignored
 * legacy shapes), so App's switch only lists those.
 */
export function hostMessageToAction(msg: HostToWebview): Action | undefined {
  if (TURN_MESSAGE_TYPES.includes(msg.type)) return hostTurnAction(msg);
  if (TOOL_MESSAGE_TYPES.includes(msg.type)) return hostToolAction(msg);
  if (LIFECYCLE_MESSAGE_TYPES.includes(msg.type)) return hostLifecycleAction(msg);
  if (DISPLAY_MESSAGE_TYPES.includes(msg.type)) return hostDisplayAction(msg);
  return undefined;
}

function hostTurnAction(msg: HostToWebview): Action | undefined {
  switch (msg.type) {
    case 'generationStarted':
      return {
        type: 'GENERATION_STARTED',
        ...(msg.conversationId !== undefined ? { convId: msg.conversationId } : {}),
      };
    case 'token':
      return {
        type: 'TOKEN',
        text: msg.text,
        ...(msg.createdAt !== undefined ? { createdAt: msg.createdAt } : {}),
        ...(msg.conversationId !== undefined ? { convId: msg.conversationId } : {}),
      };
    case 'notice':
      return {
        type: 'NOTICE',
        message: msg.message,
        ...(msg.conversationId !== undefined ? { convId: msg.conversationId } : {}),
        ...(msg.preformatted !== undefined ? { preformatted: msg.preformatted } : {}),
      };
    case 'reasoningToken':
      return {
        type: 'REASONING_TOKEN',
        text: msg.text,
        ...(msg.createdAt !== undefined ? { createdAt: msg.createdAt } : {}),
        ...(msg.conversationId !== undefined ? { convId: msg.conversationId } : {}),
      };
    case 'done':
      return {
        type: 'DONE',
        ...(msg.conversationId !== undefined ? { convId: msg.conversationId } : {}),
        finishReason: msg.finishReason,
        // Passed through, never inferred: the host decides which single turn
        // ending is eligible to suggest a next prompt, and says so by sending
        // the field. Every other `done` arrives without it.
        ...(msg.nextSuggestion ? { nextSuggestion: msg.nextSuggestion } : {}),
      };
  }
  return undefined;
}

function hostToolAction(msg: HostToWebview): Action | undefined {
  switch (msg.type) {
    case 'toolCallProgress':
      return {
        type: 'TOOL_CALL_PROGRESS',
        ...(msg.conversationId !== undefined ? { convId: msg.conversationId } : {}),
        index: msg.index,
        toolName: msg.toolName,
        tokens: msg.tokens,
        ...(msg.toolCallId ? { toolCallId: msg.toolCallId } : {}),
        ...(msg.target ? { target: msg.target } : {}),
      };
    case 'toolActivity':
      return {
        type: 'TOOL_ACTIVITY',
        toolName: msg.toolName,
        ...(msg.toolCallId !== undefined ? { toolCallId: msg.toolCallId } : {}),
        ...(msg.detail !== undefined ? { detail: msg.detail } : {}),
        ...(msg.conversationId !== undefined ? { convId: msg.conversationId } : {}),
      };
    case 'toolResult':
      return {
        type: 'TOOL_RESULT',
        toolName: msg.toolName,
        ...(msg.toolCallId !== undefined ? { toolCallId: msg.toolCallId } : {}),
        label: msg.label,
        text: msg.text,
        totalChars: msg.totalChars,
        ...(msg.questionRecord ? { questionRecord: msg.questionRecord } : {}),
        ...(msg.filePath ? { filePath: msg.filePath } : {}),
        ...(msg.isError ? { isError: true } : {}),
        ...(msg.conversationId !== undefined ? { convId: msg.conversationId } : {}),
      };
    case 'fileDiff':
      return {
        type: 'FILE_DIFF',
        ...(msg.toolCallId !== undefined ? { toolCallId: msg.toolCallId } : {}),
        filePath: msg.filePath,
        hunks: msg.hunks,
        isNew: msg.isNew,
        isDeleted: msg.isDeleted,
        ...(msg.conversationId !== undefined ? { convId: msg.conversationId } : {}),
      };
  }
  return undefined;
}

function hostLifecycleAction(msg: HostToWebview): Action | undefined {
  switch (msg.type) {
    case 'error':
      return {
        type: 'ERROR',
        message: msg.message,
        ...(msg.conversationId !== undefined ? { convId: msg.conversationId } : {}),
      };
    case 'ready':
      return {
        type: 'READY',
        ...(msg.conversationId !== undefined ? { convId: msg.conversationId } : {}),
      };
    case 'backendStarting':
      return {
        type: 'BACKEND_STARTING',
        message: msg.message,
        ...(msg.conversationId !== undefined ? { convId: msg.conversationId } : {}),
      };
    case 'backendDown':
      return {
        type: 'BACKEND_DOWN',
        message: msg.message,
        ...(msg.conversationId !== undefined ? { convId: msg.conversationId } : {}),
      };
    case 'models':
      return {
        type: 'MODELS',
        models: msg.models,
        active: msg.active,
        // Both ride the same refresh path as the model picker; a config change
        // re-posts the message and the mic button follows it.
        ...(msg.voiceEnabled !== undefined ? { voiceEnabled: msg.voiceEnabled } : {}),
        ...(msg.voiceMode !== undefined ? { voiceMode: msg.voiceMode } : {}),
      };
    case 'voiceState':
      return {
        type: 'VOICE_STATE',
        conversationId: msg.conversationId,
        state: msg.state,
        ...(msg.error !== undefined ? { error: msg.error } : {}),
      };
    case 'checkpointReady':
      return {
        type: 'CHECKPOINT_READY',
        ...(msg.conversationId !== undefined ? { convId: msg.conversationId } : {}),
        stats: msg.stats,
      };
    case 'checkpointDismissed':
      return {
        type: 'CHECKPOINT_DISMISSED',
        ...(msg.conversationId !== undefined ? { convId: msg.conversationId } : {}),
      };
  }
  return undefined;
}

function hostDisplayAction(msg: HostToWebview): Action | undefined {
  switch (msg.type) {
    case 'clankerChanged':
      return { type: 'CLANKER_CHANGED', enabled: msg.enabled, conversationId: msg.conversationId };
    case 'remoteStatus':
      return { type: 'REMOTE_STATUS', transports: msg.transports, paired: msg.paired };
    case 'activityView':
      return { type: 'ACTIVITY_VIEW', mode: msg.mode };
    case 'thinkingDisplay':
      return { type: 'THINKING_DISPLAY', mode: msg.mode };
  }
  return undefined;
}
