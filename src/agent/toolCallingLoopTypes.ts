import type { ModelConfig } from '../config/types';
import type { ToolCallProgressHandler, UsageHandler } from '../llm/OpenAIClient';
import type { ChatMessage, ToolCall, ToolDefinition } from '../llm/types';
import type { StopChecksWiring } from './stopChecks';
import type { HeldSchemaProperty } from './truncationRecovery';
import type { ToolResultContextResult } from './toolResultContext';
import type { OutputRoomBudget, PromptRequestSnapshot } from '../util/contextBudget';
import type { RequestFingerprint } from '../sessions/requestFingerprint';
import type { RequestStatsHandler } from '../sessions/requestStats';

/** Inputs and outputs shared by the tool-calling loop and its turn adapter. */
export interface ToolCallingLoopOptions {
  nextSuggestion?: boolean;
  /** Re-resolved on every round because the backend pool can rotate endpoints. */
  resolveBaseUrl: () => Promise<string>;
  model: ModelConfig;
  messages: ChatMessage[];
  /** Rebuilt each round so a just-loaded lazy group is present immediately. */
  getToolDefinitions: () => ToolDefinition[];
  /** Runs the round's calls and reports whether any mutating tool succeeded.
   *  `void` stays in the union for callers that answer nothing, which read as
   *  false: the thinking-loop guard counts heavy rounds without a mutation. */
  dispatchToolCalls: (
    calls: ToolCall[],
    messages: ChatMessage[],
  ) => Promise<{
    mutatingSucceeded: boolean;
  } | void>;
  /** True once this turn must end where it stands: an owner approval card in this
   *  chat went unanswered, so the calls already in flight finish, their results go
   *  into the transcript, and no further model round runs. Read between rounds only. */
  shouldEndTurn?: () => boolean;
  prepareMessages?: (messages: ChatMessage[]) => ChatMessage[] | ToolResultContextResult;
  signal: AbortSignal;
  apiKey?: string;
  getApiKey?: () => string | undefined;
  /** This chat's name, for a local Strata engine's Monitor page. `ChatClient`
   *  decides whether the endpoint understands it, so the label travels with the
   *  request and nothing else reads it. Absent: no label is sent. */
  laneLabel?: string;
  maxRounds: number;
  /** The model's `writeChunkLimit`; truncation recovery stays under it. */
  writeChunkLimit?: number;
  /** Schema properties hidden until truncation; the tool handler still accepts them for replayed calls.
   * This withholds split-write choices until the current turn actually needs them.
   */
  holdUntilTruncation?: readonly HeldSchemaProperty[];
  maxOutputTokens?: number;
  nativeTools: boolean;
  stripAllTools?: boolean;
  canUseThinkingKwargs?: boolean;
  stripThinkingChannels?: boolean;
  onToken?: (text: string, createdAt?: number) => void;
  onReasoning?: (text: string, createdAt?: number) => void;
  onToolCallProgress?: ToolCallProgressHandler;
  onDone?: (finishReason: string | null, nextSuggestion?: string) => void;
  onRepeatedCall?: () => void;
  onNativeFallback?: () => void;
  /** Called as soon as a transcript entry is appended, before the turn ends. */
  onMessagesChanged?: () => void;
  /**
   * Actual tool names from the request, after all filtering, before dispatch,
   * with the request's head as hashes (see requestFingerprint.ts).
   */
  onToolsOffered?: (names: readonly string[], fingerprint: RequestFingerprint) => void;
  /** Definitions for registered tools this request does not list, so a tool call
   *  the model wrote as text still gets typed arguments and passes the name filter. */
  getTextCallDefinitions?: () => ToolDefinition[];
  /** Every tool name this round's text gave, and which of them were unlisted. */
  onTextToolCalls?: (names: readonly string[], unlisted: readonly string[]) => void;
  /** Finished client-side measurements and the exact serialized request body. */
  onRequestStats?: RequestStatsHandler;
  /** Finished narration for a round that calls tools. */
  onRoundNarration?: (text: string) => void;
  /** Request exact provider usage in the final stream frame. */
  includeUsage?: boolean;
  onUsage?: (usage: Parameters<UsageHandler>[0], request: PromptRequestSnapshot) => void;
  /** Claim messages waiting for the next safe gap after a completed tool round. */
  drainTells?: () => Promise<{
    messages: ChatMessage[];
    settle?: () => Promise<void>;
  }>;
  /** Fired when a tool call was cut off and the loop asks for it in chunks. */
  onTruncatedToolCall?: (info: { toolName: string | undefined; approxBytes: number }) => void;
  /** Output room and optional extra slack for the actual normalized request. */
  getOutputRoom?: (
    messages: ChatMessage[],
    tools: ToolDefinition[],
  ) => number | OutputRoomBudget | undefined;
  isMutatingTool?: (name: string) => boolean;
  /** The stop checks (plan §1C): this turn's mutation/command evidence and the
   *  workspace's `gate_commands` declaration. Absent, or without a declaration,
   *  both checks are inert and the seam costs nothing. */
  stopChecks?: StopChecksWiring | undefined;
  /** Clock for the stop-check budget note, so a test can pin the date it says.
   *  Absent, the note carries the real day. */
  today?: (() => string) | undefined;
  /** Compacts between rounds; `exhausted` means the next round cannot fit. */
  compactMidTurn?: (
    request: {
      exhausted: boolean;
      rawUsed?: number | undefined;
      trimmedUsed?: number | undefined;
      sentForecast?: number | undefined;
      trimAdvanced?: boolean;
    },
    signal?: AbortSignal,
  ) => Promise<boolean>;
}

export interface ToolCallingLoopResult {
  finishReason: string | null;
  finalText: string;
  rounds: number;
  repeatedCall: boolean;
  /** The loop stopped because it ran out of rounds, not because the model was done. */
  hitRoundCap: boolean;
  /** The model stopped while still inside its thinking block, leaving no answer. */
  stoppedWhileReasoning?: boolean;
}
