import type { QuestionAnswerRecord, QuestionSpec, StructuredAnswer } from '../util/questionAnswers';
import type { ChatAttachmentRef } from '../llm/types';
import type { AgentSenderMetadata } from '../agentMesh/links/chatAgentLinks';
import type { ActivityViewMode, ThinkingDisplayMode } from './activityViewSetting';
import type { DisplayPersistMessage } from './conversation/sessionTypes';
export type { ChatAttachmentRef };

// Re-exported rather than moved out of reach, the way `conversationMessages.ts`
// and `jobPanelMessages.ts` are: the bridge stays the single import for every
// message shape, and the declarations live where the row's own fields do. Both
// rows carry `title_source`, `origin_agent`, the stored `origin_channel` and the
// live `bound_channel`, because a panel row cannot tell an agent's brief or a
// phone's start from a person's sentence without them.
export type { SessionTabMeta, SessionHistoryMeta } from './conversation/sessionMetaMessages';
import type { SessionTabMeta, SessionHistoryMeta } from './conversation/sessionMetaMessages';
export type { SessionSearchQueryMsg } from './conversation/sessionSearchMessages';
import type {
  SessionSearchQueryMsg,
  SessionSearchResultMsg,
} from './conversation/sessionSearchMessages';
/** Slash commands from the sidebar input (`/` menu); kept in sync with `webview-ui/src/slashCommands.ts`. */
export type ForgeSlashCommandId =
  | 'unloadModel'
  | 'chatMode'
  | 'unloadAll'
  | 'restartBackend'
  | 'reindex'
  | 'newChat'
  | 'showMemories'
  | 'rename'
  | 'checkin'
  | 'context'
  | 'config'
  | 'logs'
  | 'board'
  | 'clearChat'
  | 'review'
  | 'compact'
  | 'undo'
  | 'keep'
  | 'reloadWindow'
  | 'initForge'
  | 'clanker'
  | 'approvals'
  | 'system'
  | 'linkAgent'
  | 'unlinkAgent';

// ── Host → Webview ────────────────────────────────────────────────────────────
interface TokenMsg {
  type: 'token';
  text: string;
  createdAt?: number;
  conversationId?: string;
}
/** A non-model status row displayed in the conversation. */
interface NoticeMsg {
  type: 'notice';
  message: string;
  conversationId?: string;
  /** Render the message verbatim in a monospace block instead of as a one-line
   *  status row. For reports whose columns carry meaning (`/system`). */
  preformatted?: boolean;
  /** `warning` is sent to remote chats as a new message (a phone push), not an edit. */
  severity?: 'info' | 'warning';
}
interface ReasoningTokenMsg {
  type: 'reasoningToken';
  text: string;
  createdAt?: number;
  conversationId?: string;
}
interface GenerationStartedMsg {
  type: 'generationStarted';
  conversationId?: string;
}
/** Prompt admitted from a paired chat or VS Code command rather than local webview input.
 * Persist its user bubble before streaming; session sync preserves local streaming transcripts.
 */
interface UserPromptMsg {
  type: 'userPrompt';
  text: string;
  createdAt?: number;
  conversationId: string;
  /** A tell the running turn just took in: shown inline, it opens no turn. */
  midTurn?: boolean;
  /** Files sent with a prompt from outside the webview (a paired chat), for its bubble. */
  attachments?: AttachmentData[];
  sender?: AgentSenderMetadata;
}
interface DoneMsg {
  type: 'done';
  nextSuggestion?: string;
  finishReason: string | null;
  conversationId?: string;
}
interface ErrorMsg {
  type: 'error';
  message: string;
  conversationId?: string;
}
interface ReadyMsg {
  type: 'ready';
  conversationId?: string;
}
interface BackendStartingMsg {
  type: 'backendStarting';
  message: string;
  conversationId?: string;
}
interface BackendDownMsg {
  type: 'backendDown';
  message: string;
  conversationId?: string;
}
export type { ModelResidency, ModelEntry } from './modelMessages';
import type { ModelsMsg } from './modelMessages';
export interface CheckpointReadyMsg {
  type: 'checkpointReady';
  conversationId?: string;
  /** Net change of the pending checkpoint (`checkpointStats.ts`). */
  stats: CheckpointStats;
}
interface CheckpointDismissedMsg {
  type: 'checkpointDismissed';
  conversationId?: string;
}
/** @deprecated Prefer sessionSync — kept for compat with stale webviews. */
interface NewChatMsg {
  type: 'newChat';
}

// The approval card's own shapes — `confirmRequest`, `confirmResolved`,
// `confirmResponse`, the offers the card carries and the ways it may be
// answered — live in `approvalMessages.ts`, because the card is one concern that
// the sidebar, the Telegram mirror and the gate ledger all read the same way.
import type {
  ConfirmRequestMsg,
  ConfirmResolvedMsg,
  ConfirmResponseMsg,
  ResetApprovalsMsg,
} from './approval/approvalMessages';
/**
 * An agent question raised by `ask_user`.
 *
 * Deliberately shaped like ConfirmRequestMsg: both are modal, both can be
 * settled by a surface other than this webview, and both therefore need a
 * resolved counterpart. The difference is that a question can want free text
 * back, which an approval's two buttons cannot carry.
 */
interface QuestionRequestMsg {
  type: 'question';
  id: string;
  prompt: string;
  placeholder?: string;
  specs: readonly QuestionSpec[];
  conversationId?: string;
}
/** A question something else settled — a paired chat, or a cancelled turn. */
interface QuestionResolvedMsg {
  type: 'questionResolved';
  id: string;
}
/**
 * A finished tool call. Replaces the old practice of injecting a flattened
 * 600-char preview into the assistant token stream as fake markdown: that could
 * not be collapsed (it was not a message) and destroyed the newlines of any
 * long result, such as a delegated CLI agent's report.
 */
interface ToolResultMsg {
  type: 'toolResult';
  toolName: string;
  /** Correlates a result with its activity row when a model issued parallel calls. */
  toolCallId?: string;
  /** One-line row label — a path for read-only tools, else a short summary. */
  label: string;
  /** Full result text, capped for display and with newlines intact. */
  text: string;
  /** Size of the untruncated result, so the row can say what was cut. */
  totalChars: number;
  /** Structured answer captured by `ask_user`, for the read-only transcript card. */
  questionRecord?: QuestionAnswerRecord;
  /** Absolute path to offer as an "open" link, when the tool touched one file. */
  filePath?: string;
  isError?: boolean;
  conversationId?: string;
}
interface ToolActivityMsg {
  type: 'toolActivity';
  toolName: string;
  /** Native tool-call id, when this activity represents one model tool call. */
  toolCallId?: string;
  detail?: string;
  conversationId?: string;
}
export interface ToolCallProgressMsg {
  type: 'toolCallProgress';
  conversationId?: string;
  index: number;
  toolCallId?: string;
  toolName: string;
  target?: string;
  tokens: number;
}
interface TokenBudgetMsg {
  type: 'tokenBudget';
  used: number;
  max: number;
  compactAt?: number;
}

export type { DiffHunk } from '../util/diffMessages';
import type { CheckpointStats, FileDiffMsg } from '../util/diffMessages';

interface ClankerChangedMsg {
  type: 'clankerChanged';
  enabled: boolean;
  /** Which chat: Clanker is armed one chat at a time. */
  conversationId: string;
}

/** External reach, sent on handshake and transport or pairing changes. */
interface RemoteStatusMsg {
  type: 'remoteStatus';
  /** Running transports, sorted; empty when remote control is off. */
  transports: string[];
  /** True when at least one running transport has a paired owner. */
  paired: boolean;
}

type ActivityViewMsg =
  | { type: 'activityView'; mode: ActivityViewMode }
  | { type: 'thinkingDisplay'; mode: ThinkingDisplayMode };
// Dictation shapes live in `voice/dictationMessages.ts`, the way every panel's
// rows live beside their own fields: the bridge stays the single import.
import type {
  VoiceStateMsg,
  VoiceTranscriptMsg,
  VoiceStartMsg,
  VoiceStopMsg,
} from './voice/dictationMessages';
type SetInputMsg = { type: 'setInput'; text: string; conversationId?: string };
/** @deprecated Replaced by sessionSync on load. */
interface HistoryRestoreMsg {
  type: 'historyRestore';
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
}
interface ThreadStreamStateChangedMsg {
  type: 'thread-stream-state-changed';
}
interface ThreadReadStateChangedMsg {
  type: 'thread-read-state-changed';
}

/** A divider row marking one compaction; display only, never sent to the model. */
export interface CompactionDividerMessage {
  role: 'compaction';
  content: 'Context compacted';
  generation: number;
  source?: 'auto' | 'manual';
}

/**
 * A transcript row as the host sends it: `msgIndex` is the host message it came from
 * (a marker after the last message is `totalMsgs`). Absent on rows the webview made.
 */
export type SyncedTranscriptRow = (DisplayPersistMessage | CompactionDividerMessage) & {
  msgIndex?: number;
};

/** Which host messages a chat's sent rows cover, and the epoch they belong to. */
export interface TranscriptRowWindow {
  firstMsg: number;
  totalMsgs: number;
  epoch: number;
}

/** Authoritative multi-tab state (tabs + transcripts). */
export interface SessionSyncMsg {
  type: 'sessionSync';
  activeId: string;
  tabs: SessionTabMeta[];
  history: SessionHistoryMeta[];
  archived: SessionHistoryMeta[];
  waitingIds: string[];
  messagesById: Record<string, SyncedTranscriptRow[]>;
  /** Per chat in `messagesById`: the host messages its rows cover. */
  rowWindowById: Record<string, TranscriptRowWindow>;
  /**
   * Webview-URI prefix for the chat attachment store, so a transcript row's
   * `relativePath` resolves to something the webview may load. Absent when the
   * host has no attachment store — rows then render as plain file chips.
   */
  attachmentsRoot?: string;
  /**
   * The size the owner saved for the history panel, read from `globalState` on
   * this window's load. Absent means "no saved size": the panel keeps its
   * default rather than guessing one, so an absent field is not a zero.
   */
  historyPanelSize?: HistoryPanelSize;
}

/** Webview asks for the rows of the messages before `beforeMsg` (one page). */
export interface LoadOlderRowsMsg {
  type: 'loadOlderRows';
  conversationId: string;
  beforeMsg: number;
  count: number;
  epoch: number;
}

/**
 * Host answer to `loadOlderRows`: rows of `[firstMsg, beforeMsg)`. `error` is set (and
 * `rows` empty) when the request was refused: `stale` (the epoch moved; a fresh tail
 * follows), `range` (`beforeMsg` outside `[0, totalMsgs]`) or `unknown-chat`.
 */
export interface OlderRowsMsg {
  type: 'olderRows';
  conversationId: string;
  beforeMsg: number;
  firstMsg: number;
  totalMsgs: number;
  epoch: number;
  attachmentsRoot?: string;
  rows: SyncedTranscriptRow[];
  error?: 'stale' | 'range' | 'unknown-chat';
}

/**
 * Which folder this window's tools actually resolve against.
 *
 * Every `path`, `cwd`, and glob resolves against `workspaceFolders[0]`, which
 * is not always the folder the user believes they opened — a multi-root
 * workspace listing another project first silently aims the whole agent at it.
 * The header shows this so the answer is visible before a turn runs, not after
 * the model reports a surprising root.
 */
interface WorkspaceInfoMsg {
  type: 'workspaceInfo';
  name: string;
  path: string;
  extraRoots: number;
  stale: boolean;
  rootUri?: string;
  screenshotsUri?: string;
}

/** The day's opening (`forgeOpening.ts`): is an empty chat on screen, or play it now. */
interface OpeningMsg {
  type: 'opening';
  step: 'ask' | 'play';
}

/** An empty chat is on screen, so the day's opening could play. */
interface OpeningReadyMsg {
  type: 'openingReady';
}

import type {
  JobsSnapshotMsg,
  JobOpenedMsg,
  JobsPanelOpenedMsg,
  JobsPanelClosedMsg,
  OpenJobMsg,
} from './jobPanelMessages';
export type { JobPanelMeta } from './jobPanelMessages';

// The saved panel size travels inside `sessionSync`, so reloads need no extra message.
export type { HistoryPanelSize } from './historyPanelSize';
import type { HistoryPanelSize, HistoryPanelSizeMsg } from './historyPanelSize';

export type HostToWebview =
  | TokenMsg
  | NoticeMsg
  | ReasoningTokenMsg
  | GenerationStartedMsg
  | UserPromptMsg
  | DoneMsg
  | ErrorMsg
  | ReadyMsg
  | BackendStartingMsg
  | BackendDownMsg
  | ModelsMsg
  | CheckpointReadyMsg
  | CheckpointDismissedMsg
  | NewChatMsg
  | ConfirmRequestMsg
  | ConfirmResolvedMsg
  | QuestionRequestMsg
  | QuestionResolvedMsg
  | ToolActivityMsg
  | ToolCallProgressMsg
  | ToolResultMsg
  | TokenBudgetMsg
  | SetInputMsg
  | HistoryRestoreMsg
  | ThreadStreamStateChangedMsg
  | ThreadReadStateChangedMsg
  | SessionSyncMsg
  | OlderRowsMsg
  | FileDiffMsg
  | ClankerChangedMsg
  | RemoteStatusMsg
  | ActivityViewMsg
  | VoiceStateMsg
  | VoiceTranscriptMsg
  | WorkspaceInfoMsg
  | OpeningMsg
  | JobsSnapshotMsg
  | JobOpenedMsg
  | SessionSearchResultMsg;

// ── Webview → Host ──────────────────────────────────────────────────────────

// Re-exported rather than moved out of reach: the bridge stays the single
// import for every message shape, wherever the declaration happens to live.
export type { WebviewDiagnosticMsg } from './diagnosticMessages';

import type { WebviewDiagnosticMsg } from './diagnosticMessages';

export interface AttachmentData {
  name: string;
  /** MIME type: 'image/png', 'image/jpeg', 'text/plain', etc. */
  mediaType: string;
  /** Base64-encoded for images; raw UTF-8 text for text files. */
  data: string;
}

interface SendMsg {
  type: 'send';
  text: string;
  createdAt?: number;
  attachments?: AttachmentData[];
  /** Set by the standby-prompt queue so it stays with the conversation that queued it. */
  conversationId?: string;
  /** Present on a mid-turn tell: the id `cancelTell` withdraws it by. */
  tellId?: string;
}
import type { CancelTellMsg, SendQueuedNowMsg } from './tellMessages';
interface CancelMsg {
  type: 'cancel';
}
interface SwitchModelMsg {
  type: 'switchModel';
  name: string | null;
}
interface WebviewReadyMsg {
  type: 'webviewReady';
  /** The available screen size, reported on mount so browser tools can size the viewport. */
  screen?: { width: number; height: number };
}
interface QueuedConversationIdsMsg {
  type: 'queuedConversationIds';
  ids: string[];
}
interface UndoMsg {
  type: 'undo';
}
interface KeepMsg {
  type: 'keep';
}
/** Open the pending turn's changes in the native diff editor, without dismissing. */
interface ReviewCheckpointMsg {
  type: 'reviewCheckpoint';
}
import type {
  NewChatRequestMsg,
  NewConversationMsg,
  SwitchConversationMsg,
  CloseConversationMsg,
  RestoreConversationMsg,
  DeleteConversationMsg,
  RenameConversationMsg,
  DraftBearingConversationIdsMsg,
  SetConversationKeepOpenMsg,
} from './conversation/conversationMessages';

// v0.2+ additions
/** The sidebar's answer or explicit skip for a pending question. */
type QuestionResponseMsg =
  | {
      type: 'questionResponse';
      id: string;
      kind: 'answer';
      answer: StructuredAnswer;
    }
  | {
      type: 'questionResponse';
      id: string;
      kind: 'skip';
    };
interface RunSlashCommandMsg {
  type: 'runSlashCommand';
  commandId: ForgeSlashCommandId;
  agentKind?: string;
  sessionId?: string;
  approvalAction?: 'reset' | 'invalid';
}

import type { OpenFileMsg, OpenAttachmentMsg } from './openMessages';

export type WebviewToHost =
  | LoadOlderRowsMsg
  | SendMsg
  | CancelMsg
  | CancelTellMsg
  | SendQueuedNowMsg
  | SwitchModelMsg
  | WebviewReadyMsg
  | QueuedConversationIdsMsg
  | DraftBearingConversationIdsMsg
  | SetConversationKeepOpenMsg
  | UndoMsg
  | KeepMsg
  | ReviewCheckpointMsg
  | VoiceStartMsg
  | VoiceStopMsg
  | NewChatRequestMsg
  | NewConversationMsg
  | SwitchConversationMsg
  | CloseConversationMsg
  | RestoreConversationMsg
  | DeleteConversationMsg
  | RenameConversationMsg
  | ResetApprovalsMsg
  | ConfirmResponseMsg
  | QuestionResponseMsg
  | OpenFileMsg
  | OpenAttachmentMsg
  | RunSlashCommandMsg
  | WebviewDiagnosticMsg
  | JobsPanelOpenedMsg
  | JobsPanelClosedMsg
  | OpenJobMsg
  | HistoryPanelSizeMsg
  | OpeningReadyMsg
  | SessionSearchQueryMsg;
