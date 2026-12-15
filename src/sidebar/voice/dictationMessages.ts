/**
 * Dictation message shapes for the sidebar bridge
 * (SIDEBAR_VOICE_INPUT_PLAN.md). Declared here, not inline in `messageBridge.ts`,
 * the way `conversationMessages.ts` and `jobPanelMessages.ts` are: the bridge
 * stays the single import for every message shape, and the declarations live
 * where the row's own fields do.
 */

/**
 * Dictation state for one conversation. The `transcribing` state holds until a
 * terminal `voiceState` or `voiceTranscript` arrives; `error` clears the
 * recording state. `conversationId` rides on both messages so a multi-tab
 * webview attributes correctly.
 */
export interface VoiceStateMsg {
  type: 'voiceState';
  conversationId: string;
  state: 'recording' | 'transcribing' | 'idle';
  error?: string;
}

/** A finished dictation transcript, for the composer of the message's conversation. */
export interface VoiceTranscriptMsg {
  type: 'voiceTranscript';
  conversationId: string;
  text: string;
  /** True when `voice.input.auto_send` is on and the text has ≥3 words: submit it. */
  autoSend?: boolean;
}

/** Start dictation for one conversation (hold mode: pointerdown; tap mode: tap). */
export interface VoiceStartMsg {
  type: 'voiceStart';
  conversationId: string;
}

/** Stop dictation for one conversation; idempotent when nothing is recording. */
export interface VoiceStopMsg {
  type: 'voiceStop';
  conversationId: string;
}
