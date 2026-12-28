/**
 * What the host reports outward: the model picker's contents, the session
 * snapshot the webview renders tabs from, and the metrics the status bar shows.
 *
 * Split out of `SidebarProvider`, which owns the wiring and the lifecycle.
 * Everything here is a pure projection of config/session state into a payload —
 * no posting, no mutation — so each can be asserted directly in a test.
 */

import type { ForgeConfig } from '../config/types';
import type { ArchivedSessionMeta } from './conversation/ArchivedSessions';
import { availableProfilesFor, mergeGroupsIntoModel } from '../config/ConfigResolver';
import type { HostToWebview, ModelResidency, SessionSyncMsg } from './messageBridge';
import type { HistoryPanelSize } from './historyPanelSize';
import { withOriginChannel } from './chatProvenance';
import { conversationModelName } from '../chat/conversationModel';
import { classifyModelRoute } from '../llm/ModelRouteClassifier';
import { isManagedExternalModel } from '../backend/ExternalModelServers';
import type { ConversationRuntime, SidebarRuntime } from './conversation/sessionTypes';
import {
  historyMetasFromSession,
  displayTranscriptRowsById,
  tabMetasFromSession,
} from './conversation/sessionProjections';
import { describeModelPickerModel } from '../chat/modelPicker';
import { reportedContextTokens } from '../util/contextBudget';
import type { SessionTimeSnapshot } from '../vscode/SessionTimeStatusBar';
import type { LiveStreamEstimate } from './LiveStreamMeter';
import type { UserQuestionRequestEvent } from './UserQuestionService';

/**
 * The picker payload for a live session: `buildModelsMessage` plus which
 * conversation's pin applies. The active tab's pin beats the config default
 * because that is what sending does, and this is the projection that has the
 * session in hand — `SidebarProvider` used to do the lookup itself, and the
 * provider is at this repo's 500-line stop while a new panel bridge needs room.
 */
export function modelsMessageFor(
  sidebar: SidebarRuntime,
  config: ForgeConfig,
  pool?: ModelResidencySource,
): HostToWebview {
  const active = sidebar.conversations.find(
    (conversation) => conversation.id === sidebar.activeConversationId,
  );
  return buildModelsMessage(config, pool, conversationModelName(config, active));
}

/** Publish the model list and active selection; session sync does not carry a model.
 */
/** Residency the pool can speak to. Remote routes get `undefined` — see
 *  `ModelEntry.residency`. */
function residencyOf(
  model: Parameters<typeof describeModelPickerModel>[0],
  pool: ModelResidencySource | undefined,
): ModelResidency | undefined {
  if (!pool) return undefined;
  // Strata-style servers are openai-compatible, so they route as cloud, but
  // Forge loads and unloads them: ready once used, cold after an unload.
  if (isManagedExternalModel(model)) return pool.isModelReady(model.name) ? 'ready' : 'cold';
  const route = classifyModelRoute(model);
  if (route !== 'local-llama' && route !== 'local-ollama') return undefined;
  if (!pool.isLoaded(model.name)) return 'cold';
  return pool.isModelReady(model.name) ? 'ready' : 'loading';
}

/** The slice of the pool this projection needs, so tests need not build one. */
export interface ModelResidencySource {
  isLoaded(modelName: string): boolean;
  isModelReady(modelName: string): boolean;
}

/**
 * Voice input is dshow-only in v1, so the mic-button signal is FALSE on
 * macOS/Linux (SIDEBAR_VOICE_INPUT_PLAN.md, Claude MEDIUM-6). It mirrors
 * `resolve()`'s backend requirements (FIX-B): FALSE when the model is unset,
 * when the resident server is enabled WITHOUT its binary (resolve throws),
 * or when NEITHER backend can run — resident server disabled AND no
 * `voice.whisper_binary` (Claude L4/FIX-8) — so the button never shows a
 * config that would fail on every press.
 */
export function voiceEnabledFor(config: ForgeConfig): boolean {
  if (process.platform !== 'win32') return false;
  const voice = config.voice;
  if (voice?.enabled !== true || !voice.whisper_model) return false;
  if (voice.server?.enabled === true) return Boolean(voice.server.binary);
  return Boolean(voice.whisper_binary);
}

/** The sidebar dictation gesture: `voice.input.mode`, default 'hold'. */
function voiceModeFor(config: ForgeConfig): 'hold' | 'tap' {
  return config.voice?.input?.mode ?? 'hold';
}

export function buildModelsMessage(
  config: ForgeConfig,
  pool?: ModelResidencySource,
  /** The active tab's pin wins over the config default, just like sending does. */
  activeModel: string | null = config.active_model,
): HostToWebview {
  return {
    type: 'models',
    models: config.models.map((configured) => {
      const model = mergeGroupsIntoModel(config, configured);
      const profiles = availableProfilesFor(config, model.name);
      const residency = residencyOf(model, pool);
      const picker = describeModelPickerModel(model);
      // Spread rather than assign undefined: exactOptionalPropertyTypes draws a
      // distinction between an absent key and an explicit undefined, and
      // "no dot" is the absent case.
      return {
        ...picker,
        provider: model.provider ?? 'llama.cpp',
        ...(profiles.length > 0 ? { profiles } : {}),
        ...(residency ? { residency } : {}),
      };
    }),
    active: activeModel,
    // Dictation signals ride the models message (SIDEBAR_VOICE_INPUT_PLAN.md
    // MEDIUM-1): the button's visibility and gesture mode follow the same
    // refresh path as the model picker.
    voiceEnabled: voiceEnabledFor(config),
    voiceMode: voiceModeFor(config),
  };
}

/** What the session sync reads beyond the sidebar and the streaming ids: the
 *  per-chat active time, the badge inputs, and the archived rows to fold in. */
export interface SessionSyncOptions {
  sessionActiveMs: (conversation: ConversationRuntime) => number;
  attachmentsRoot?: string | undefined;
  waitingIds?: ReadonlySet<string>;
  archived?: ArchivedSessionMeta[] | undefined;
  historyPanelSize?: HistoryPanelSize | undefined;
  /** Which remote chat each conversation id is bound to, for the phone badge. */
  originChannelOf?: (conversationId: string) => string | undefined;
  /** True when the panel already holds this chat's rows, so they are left out. */
  rowsHeld?: (conversationId: string) => boolean;
}

/** Build the webview payload from the active tab and streaming conversations only.
 * Preserve active rows; absent `messagesById` entries mean unchanged, not empty.
 */
export function buildSessionSyncMessage(
  sidebar: SidebarRuntime,
  streamingIds: ReadonlySet<string>,
  options: SessionSyncOptions,
): SessionSyncMsg {
  const {
    sessionActiveMs,
    attachmentsRoot,
    waitingIds = new Set<string>(),
    archived = [],
    historyPanelSize,
    originChannelOf,
    rowsHeld,
  } = options;
  const wanted = new Set<string>([sidebar.activeConversationId, ...streamingIds]);
  const sendRows = new Set([...wanted].filter((id) => !rowsHeld?.(id)));
  // A row can briefly duplicate a chat that was just restored; the open/recent copy wins.
  const overflowRows = archived
    .filter(
      (row) =>
        !sidebar.conversations.some((c) => c.id === row.id) &&
        !sidebar.history.some((c) => c.id === row.id),
    )
    .map(
      ({
        id,
        title,
        createdAt,
        updatedAt,
        messageCount,
        active_model,
        title_source,
        origin_agent,
        origin_channel,
        opened_by,
      }) => ({
        id,
        title,
        createdAt,
        updatedAt,
        messageCount,
        ...(active_model ? { active_model } : {}),
        // Every provenance field rides along, so an archived row badges exactly
        // like the same chat would have when it was still in recent history.
        ...(title_source ? { title_source } : {}),
        ...(origin_agent ? { origin_agent } : {}),
        ...(origin_channel ? { origin_channel } : {}),
        ...(opened_by ? { opened_by } : {}),
      }),
    );
  return {
    type: 'sessionSync',
    activeId: sidebar.activeConversationId,
    // The phone badge is stamped here rather than in the projections: this is
    // the one place holding both the ids the panel will draw and the binding
    // read the caller brought along.
    tabs: withOriginChannel(
      tabMetasFromSession(sidebar, streamingIds, sessionActiveMs),
      originChannelOf,
    ),
    history: withOriginChannel(historyMetasFromSession(sidebar), originChannelOf),
    archived: withOriginChannel(overflowRows, originChannelOf),
    waitingIds: [...waitingIds].filter(Boolean),
    messagesById: displayTranscriptRowsById(sidebar, sendRows),
    ...(attachmentsRoot ? { attachmentsRoot } : {}),
    // Read from `globalState` by the caller: this file projects, it does not own
    // the store the size lives in.
    ...(historyPanelSize ? { historyPanelSize } : {}),
  };
}

/** The slice of the agent loop the status-bar metrics projection needs. */
export interface SessionActivitySource {
  getSessionActiveMs(conversation: ConversationRuntime): number;
  getLiveStream(conversationId: string): LiveStreamEstimate | undefined;
}

/**
 * `buildFollowedSessionMetrics` with the agent loop handed over whole, so the
 * provider's status-bar call is one line rather than five thunks.
 */
export function followedSessionMetricsFor(
  sidebar: SidebarRuntime,
  active: ConversationRuntime,
  activity: SessionActivitySource,
  followedId: string | undefined,
): SessionTimeSnapshot {
  return buildFollowedSessionMetrics(
    sidebar,
    active,
    followedId,
    (conversation) => activity.getSessionActiveMs(conversation),
    (conversationId) => activity.getLiveStream(conversationId),
  );
}

/**
 * Feeds the status bar. `contextTokens` is deliberately the same
 * `reportedContextTokens` value the sidebar bar and the HalluMeter bridge
 * render: it used to be `last_input_tokens` alone, so the two displays
 * disagreed by the size of the last completion.
 */
/** The sidebar's rendering of a question the agent asked (`ask_user`). */
export function buildQuestionMessage(event: UserQuestionRequestEvent): HostToWebview {
  return {
    type: 'question',
    id: event.id,
    prompt: event.prompt,
    specs: event.specs,
    ...(event.placeholder !== undefined ? { placeholder: event.placeholder } : {}),
    ...(event.conversationId ? { conversationId: event.conversationId } : {}),
  };
}

/** The streamed-so-far estimate as snapshot fields; nothing while idle. */
export function liveStreamMetrics(
  live: LiveStreamEstimate | undefined,
): Pick<SessionTimeSnapshot, 'liveReasoningTokens' | 'liveAnswerTokens'> {
  return live
    ? { liveReasoningTokens: live.reasoningTokens, liveAnswerTokens: live.answerTokens }
    : {};
}

export function buildSessionMetrics(
  conv: ConversationRuntime,
  activeMs: number,
): SessionTimeSnapshot {
  return {
    activeMs,
    contextTokens: reportedContextTokens(conv),
    ...(conv.input_tokens !== undefined ? { inputTokens: conv.input_tokens } : {}),
    ...(conv.output_tokens !== undefined ? { outputTokens: conv.output_tokens } : {}),
    ...(conv.last_input_tokens !== undefined ? { currentInputTokens: conv.last_input_tokens } : {}),
    ...(conv.last_output_tokens !== undefined
      ? { currentOutputTokens: conv.last_output_tokens }
      : {}),
    ...(conv.model_request_count !== undefined ? { requestCount: conv.model_request_count } : {}),
    ...(conv.tool_call_count !== undefined ? { toolCallCount: conv.tool_call_count } : {}),
    ...(conv.compaction?.generation !== undefined
      ? { compactCount: conv.compaction.generation }
      : {}),
  };
}

/** Metrics for a followed open chat, else the active tab. */
function buildFollowedSessionMetrics(
  sidebar: SidebarRuntime,
  active: ConversationRuntime,
  followedId: string | undefined,
  activeMs: (conversation: ConversationRuntime) => number,
  live: (conversationId: string) => LiveStreamEstimate | undefined,
): SessionTimeSnapshot {
  const conversation = sidebar.conversations.find((item) => item.id === followedId) ?? active;
  return {
    ...buildSessionMetrics(conversation, activeMs(conversation)),
    ...(conversation.id !== active.id ? { following: conversation.title } : {}),
    ...liveStreamMetrics(live(conversation.id)),
  };
}
