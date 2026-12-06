import type { HostToWebview } from '../messageBridge';
import type { ConversationRuntime } from '../conversation/sessionTypes';
import type { CompactionFailureCategory } from './compactionFailure';
import type { PromptRunOptions } from '../PromptRun';
import type { CompactionAttemptLogEntry, CompactionLogEntry } from '../conversation/SessionLogger';
import type { CompactionCounterName } from './compactionHostFit';
import type { LazyToolGroupState } from '../../tools/lazyToolGroups';

export interface CompactionDeps {
  lazyToolGroups?: LazyToolGroupState;
  post: (msg: HostToWebview) => void;
  getConversation: (conversationId: string) => ConversationRuntime | undefined;
  persistSession: () => void;
  postSessionSync: () => void;
  invalidateExactTokenBudget: (conv: ConversationRuntime) => void;
  postTokenBudget: (conv: ConversationRuntime) => void;
  /**
   * Records the completed compaction on the session transcript.
   *
   * Optional: sidebar-only callers and tests omit it, and a compaction must
   * never fail because nothing is listening. `usedTokens` has to be read before
   * `invalidateExactTokenBudget` clears the counters, so the reading happens at
   * the call site rather than inside the sink.
   */
  logCompaction?: (conv: ConversationRuntime, entry: CompactionLogEntry) => void;
  /** Start / terminal / suppressed rows for one attempt; carries no source text. */
  logCompactionAttempt?: (conv: ConversationRuntime, entry: CompactionAttemptLogEntry) => void;
  /** Per-slot window and the configured auto-compaction threshold, for the log row. */
  compactionMetrics?: (conv: ConversationRuntime) => {
    max: number;
    threshold?: number;
    reasoningReserve?: number;
    outputLimitTokens?: number;
  };
  /** Counter choice for this conversation. Missing means the compatibility estimator. */
  tokenCountMode?: (conv: ConversationRuntime) => CompactionCounterName;
  /** One host-block count; configured failures refuse compaction. */
  countTokens?: (text: string, conv: ConversationRuntime) => Promise<number>;
  tokenCountEndpoint?: (conv: ConversationRuntime) => string | undefined;
  runPromptToMarkdown: (
    text: string,
    conversationId?: string,
    options?: PromptRunOptions,
  ) => Promise<string>;
  /** Current local date and time, formatted by the sidebar caller per compaction. */
  currentLocalTime: () => string;
  isStreaming: (conversationId: string) => boolean;
  /** Marks the conversation busy for the duration of the summarization call.
   *  Returns the release. */
  beginCompaction: (convId: string) => () => void;
  /**
   * Working-tree state to append to the summary, so a resumed agent can check
   * the recorded ledger against the repo without spending a tool call.
   *
   * Injected rather than imported so the git/process dependency stays out of
   * this file's tests, and optional so a caller that cannot supply one still
   * compacts — the block is evidence, never a precondition.
   */
  snapshotRepoState?: () => Promise<string>;
  /** Keys stored with `remember`, listed after the cut so `recall` has one to ask for. */
  listMemoryKeys?: () => readonly string[];
  /**
   * Host-originated compaction progress, consumed by the remote layer so a
   * phone user sees "compacting…" for work they did not start.
   * Optional: sidebar-only callers (and tests) omit it.
   */
  emitCompactionEvent?: (event: CompactionEvent) => void;
  /**
   * Called once, after a compaction has COMMITTED (`outcome === 'compacted'`).
   * Optional: a caller with nothing stateful to re-arm omits it, and a hook
   * failure never changes the compaction result.
   *
   * This is the one point every path — auto, mid-turn, manual, remote — passes
   * through, so anything that must notice a compaction notices exactly once.
   * A refused or failed compaction never reaches it.
   */
  onCompacted?: (conversationId: string) => void;
}

export type CompactionTrigger = 'auto' | 'sidebar' | 'remote' | 'admission';

export interface CompactionEvent {
  conversationId: string;
  phase: 'started' | 'finished';
  /** Set on 'finished' only — the true terminal outcome. */
  outcome?: CompactionOutcome;
  /** Which path started this compaction; drives remote delivery policy. */
  trigger: CompactionTrigger;
  /** Set when trigger === 'remote' so the origin chat is identifiable. */
  remoteOrigin?: { channel: string; chatId: string };
}

export type CompactionOutcome = 'compacted' | 'skipped' | 'failed';

export interface CompactionOptions {
  auto: boolean;
  trigger?: CompactionTrigger;
  /** Mid-turn forecast compared with the configured threshold, when known. */
  decisionTokens?: number;
  remoteOrigin?: { channel: string; chatId: string };
  /**
   * Called by the tool loop between two rounds of a turn that is still
   * running. The turn owns the streaming state, so this skips the streaming
   * guard, `beginCompaction` (whose release would clear the TURN's streaming
   * flag) and the generationStarted/done posts (which would end its bubble).
   */
  midTurn?: boolean;
  /** Optional turn abort signal so Stop cancels mid-turn compaction immediately. */
  signal?: AbortSignal;
  /** Internal policy signal shared with the attempt hold and durable diagnostics. */
  onFailureCategory?: (category: CompactionFailureCategory) => void;
  /** Internal: summarizer call count and provider finish reason for the attempt record. */
  onAttemptInfo?: (info: { calls?: number; finishReason?: string }) => void;
}
