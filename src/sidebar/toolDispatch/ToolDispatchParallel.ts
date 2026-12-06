import type { HostToWebview } from '../messageBridge';
import { applyToolNameAlias, recordToolNameAliasHit } from '../../tools/toolNameAliases';
import type { ChatMessage, ToolCall } from '../../llm/types';
import type { ToolRegistry } from '../../tools/ToolRegistry';
import type { ToolFailureTracker } from '../../tools/StripTools';
import { isJsonObject, parseJson } from '../../util/jsonInput';
import { READ_ONLY_PERMISSIONS } from '../../tools/toolContract';
import { buildWebFetchGroup } from './toolDispatchWebGroup';
import {
  evaluateToolApproval,
  readToolApprovalMetadata,
  type CachedToolApproval,
  type ToolApprovalEvaluation,
} from '../approval/toolApprovalEvaluation';
import type { ToolDispatchRoundContext } from './toolDispatchTypes';
import { getLogger } from '../../util/logger';
import { describeError } from '../../util/describeError';

const log = getLogger();

/** Only these built-in local reads may join a parallel run; this is deliberately not a name pattern. */
const PARALLEL_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'grep_search',
  'list_directory',
  'find_files',
  'git_read',
  'code_intel',
  'read_notebook',
  'recall',
  'list_memories',
  'get_editor_context',
]);

const MAX_PARALLEL_READ_CALLS = 10;

interface ParallelReadCheck {
  eligible: boolean;
  approval?: CachedToolApproval;
}

interface ParallelReadCall {
  toolCall: ToolCall;
  approval: CachedToolApproval | undefined;
}

export interface ToolDispatchEffects {
  messages: ChatMessage[];
  post: (msg: HostToWebview) => void;
  /** The success reset, plus the one refusal that is the model's protocol
   *  failing rather than the tool's (audit R1): engine-folded markup. A tool's
   *  own error no longer changes the protocol, so nothing else records failures. */
  failureTracker: Pick<ToolFailureTracker, 'reset' | 'recordNativeParseFailure'>;
}

export interface BufferedToolDispatchEffects extends ToolDispatchEffects {
  historyLength: number;
  posts: HostToWebview[];
  /** Tracker updates in the order they happened: a failure recorded before a
   *  call that ran must be applied before that call's reset, or the good call
   *  would not clear the streak the broken one raised. */
  failureTrackerUpdates: FailureTrackerUpdate[];
}

type FailureTrackerUpdate =
  | { kind: 'reset'; conversationId: string | undefined }
  | { kind: 'protocolFailure'; conversationId: string | undefined };

export function isParallelReadOnlyTool(name: string): boolean {
  return PARALLEL_READ_ONLY_TOOLS.has(name);
}

/** Sorted names for the CI guard that keeps this allowlist registered and safe. */
export function parallelReadOnlyToolNames(): readonly string[] {
  return [...PARALLEL_READ_ONLY_TOOLS].sort();
}

function isParallelReadRegistered(
  reg: ReturnType<ToolRegistry['get']>,
): reg is NonNullable<ReturnType<ToolRegistry['get']>> {
  return Boolean(
    reg &&
    (reg.permission === 'read' || reg.permission === 'git-read') &&
    reg.mutation === undefined &&
    reg.workspaceStateMutation !== true &&
    // A tool that cannot promise it changes nothing never joins a batch, whatever
    // its tier says: an MCP server's tool is tiered `read` only because Forge
    // cannot know what it does (BL-046). The same rule guards parking below.
    reg.unknownEffects !== true &&
    reg.untrustedResult !== true &&
    reg.reachesOut === undefined &&
    reg.refuseBeforeApproval === undefined,
  );
}

/**
 * Preflight one native read with the same approval policy used by the serial
 * path. Approval callbacks in this allowlist only inspect arguments/config;
 * cards and chat-rule bookkeeping remain in ToolDispatch's serial path.
 */
async function checkParallelReadCall(
  tc: ToolCall,
  context: ToolDispatchRoundContext,
  toolRegistry: ToolRegistry,
): Promise<ParallelReadCheck> {
  // Resolve a foreign name first, or an aliased read (`glob`, `ls`, `search_code`)
  // is not parallel-eligible and runs serially through dispatchOne. Same rule as
  // `toolCallPreflight.ts`: only when nothing is registered under that name, and
  // the hit is counted here when this path is the one that resolved it.
  if (!toolRegistry.get(tc.function.name)) {
    const aliased = applyToolNameAlias(tc);
    if (aliased) recordToolNameAliasHit(aliased);
  }
  if (!isParallelReadOnlyTool(tc.function.name) || context.signal?.aborted) {
    return { eligible: false };
  }
  if (context.unavailableTools?.has(tc.function.name)) return { eligible: true };

  const reg = toolRegistry.get(tc.function.name);
  if (!isParallelReadRegistered(reg)) return { eligible: false };

  // This block mirrors ToolDispatch.ts's refusal order (malformed JSON, object shape, then schema).
  const parsed = parseJson(tc.function.arguments);
  if (!parsed.ok || !isJsonObject(parsed.value)) {
    // The normal path refuses malformed arguments before it reaches approval.
    return { eligible: true };
  }

  let args: Record<string, unknown>;
  try {
    args = parsed.value;
    if (toolRegistry.invalidArgs(reg, args)) return { eligible: true };
  } catch {
    // Coercion and schema refusals also precede approval on the serial path.
    return { eligible: true };
  }

  const approval = await readToolApprovalMetadata(reg, args, context.convId);
  if (approval.kind === 'value' && approval.metadata?.reachesOut !== undefined) {
    return { eligible: false, approval };
  }
  let evaluation: ToolApprovalEvaluation;
  try {
    evaluation = evaluateToolApproval(tc, reg, args, context, approval, toolRegistry);
  } catch {
    // The call remains serial so its error is recorded at the original position.
    return { eligible: false, approval };
  }
  return { eligible: !evaluation.exitVerdict.card, approval };
}

export function createBufferedToolDispatchEffects(
  history: readonly ChatMessage[],
): BufferedToolDispatchEffects {
  const posts: HostToWebview[] = [];
  const failureTrackerUpdates: BufferedToolDispatchEffects['failureTrackerUpdates'] = [];
  const messages = [...history];
  return {
    messages,
    post: (msg) => posts.push(msg),
    failureTracker: {
      reset: (conversationId) => {
        failureTrackerUpdates.push({ kind: 'reset', conversationId });
      },
      recordNativeParseFailure: (conversationId) => {
        failureTrackerUpdates.push({ kind: 'protocolFailure', conversationId });
      },
    },
    historyLength: history.length,
    posts,
    failureTrackerUpdates,
  };
}

/** Applies each call's bookkeeping and display output in the original call order. */
export function commitBufferedToolDispatchEffects(
  buffered: BufferedToolDispatchEffects,
  messages: ChatMessage[],
  failureTracker: Pick<ToolFailureTracker, 'reset' | 'recordNativeParseFailure'>,
  post: (msg: HostToWebview) => void,
): void {
  for (const update of buffered.failureTrackerUpdates) {
    if (update.kind === 'reset') failureTracker.reset(update.conversationId);
    else failureTracker.recordNativeParseFailure(update.conversationId);
  }
  for (const msg of buffered.posts) post(msg);
  messages.push(...buffered.messages.slice(buffered.historyLength));
}

/** One dispatch whose result is held back so the model still sees results in call
 *  order while a parked call waits for its card. `promise` never rejects: the
 *  failure is recorded on the slot and rethrown when the slot reaches the head of
 *  the queue, which is the position its own error would have been reported in. */
interface HeldDispatch {
  effects: BufferedToolDispatchEffects;
  promise: Promise<void>;
  settled: boolean;
  failed: boolean;
  error?: unknown;
}

/** Everything one parallel round runs with: the round's context, the registry
 *  and transcript it writes, and the two dispatch shapes it chooses between. */
export interface ParallelDispatchOptions {
  context: ToolDispatchRoundContext;
  toolRegistry: ToolRegistry;
  messages: ChatMessage[];
  failureTracker: Pick<ToolFailureTracker, 'reset' | 'recordNativeParseFailure'>;
  post: (msg: HostToWebview) => void;
  dispatchSerial: (call: ToolCall, approval?: CachedToolApproval) => Promise<void>;
  dispatchBuffered: (
    call: ToolCall,
    approval: CachedToolApproval | undefined,
    effects: BufferedToolDispatchEffects,
  ) => Promise<void>;
}

interface HeldDispatchQueue {
  isEmpty: () => boolean;
  hold: (effects: BufferedToolDispatchEffects, run: () => Promise<void>) => void;
  pushFailed: (error: unknown) => void;
  emit: (effects: BufferedToolDispatchEffects) => void;
  drainHeld: () => Promise<void>;
  drainHeldQuietly: () => Promise<void>;
}

function createHeldDispatchQueue(
  messages: ChatMessage[],
  failureTracker: Pick<ToolFailureTracker, 'reset' | 'recordNativeParseFailure'>,
  post: (msg: HostToWebview) => void,
): HeldDispatchQueue {
  const held: HeldDispatch[] = [];
  const commitHead = (): void => {
    const head = held.shift();
    if (!head) return;
    if (head.failed) throw head.error;
    commitBufferedToolDispatchEffects(head.effects, messages, failureTracker, post);
  };
  const commitReady = (): void => {
    while (held.length > 0 && held[0].settled) commitHead();
  };
  return {
    isEmpty: () => held.length === 0,
    hold: (effects, run) => {
      const slot: HeldDispatch = {
        effects,
        settled: false,
        failed: false,
        promise: Promise.resolve(),
      };
      slot.promise = run().then(
        () => {
          slot.settled = true;
        },
        (error: unknown) => {
          slot.failed = true;
          slot.settled = true;
          slot.error = error;
        },
      );
      held.push(slot);
    },
    pushFailed: (error) => {
      held.push({
        effects: createBufferedToolDispatchEffects(messages),
        settled: true,
        failed: true,
        error,
        promise: Promise.resolve(),
      });
    },
    emit: (effects) => {
      if (held.length === 0) {
        commitBufferedToolDispatchEffects(effects, messages, failureTracker, post);
        return;
      }
      held.push({ effects, settled: true, failed: false, promise: Promise.resolve() });
      commitReady();
    },
    drainHeld: async () => {
      while (held.length > 0) {
        const head = held[0];
        if (!head.settled) await head.promise;
        commitHead();
      }
    },
    drainHeldQuietly: async () => {
      while (held.length > 0) {
        const head = held[0];
        if (!head.settled) await head.promise;
        try {
          commitHead();
        } catch (err) {
          // The caller's error still outranks this one, but the tool result this
          // commit dropped is a loss worth reading about.
          log.warn(`[ToolDispatchParallel] drain commit failed: ${describeError(err)}`);
        }
      }
    },
  };
}

async function collectParallelReadRun(
  calls: readonly ToolCall[],
  startIndex: number,
  firstCheck: ParallelReadCheck,
  context: ToolDispatchRoundContext,
  toolRegistry: ToolRegistry,
): Promise<{
  run: ParallelReadCall[];
  nextIndex: number;
  pendingCheck: ParallelReadCheck | undefined;
}> {
  const run: ParallelReadCall[] = [{ toolCall: calls[startIndex], approval: firstCheck.approval }];
  let nextIndex = startIndex + 1;
  let pendingCheck: ParallelReadCheck | undefined;
  while (nextIndex < calls.length && !context.signal?.aborted) {
    const nextCheck = await checkParallelReadCall(calls[nextIndex], context, toolRegistry);
    if (!nextCheck.eligible) {
      pendingCheck = nextCheck;
      break;
    }
    run.push({ toolCall: calls[nextIndex], approval: nextCheck.approval });
    nextIndex += 1;
  }
  return { run, nextIndex, pendingCheck };
}

async function executeParallelReadRun(
  run: ParallelReadCall[],
  options: ParallelDispatchOptions,
  queue: HeldDispatchQueue,
): Promise<void> {
  const { context, messages, dispatchSerial, dispatchBuffered } = options;
  if (run.length === 1) {
    const only = run[0];
    if (queue.isEmpty()) {
      await dispatchSerial(only.toolCall, only.approval);
      return;
    }
    const effects = createBufferedToolDispatchEffects(messages);
    await dispatchBuffered(only.toolCall, only.approval, effects);
    queue.emit(effects);
    return;
  }
  const outcomes = await runParallelReadBatch(run, context.signal, async (candidate) => {
    const effects = createBufferedToolDispatchEffects(messages);
    await dispatchBuffered(candidate.toolCall, candidate.approval, effects);
    return effects;
  });
  for (const outcome of outcomes) {
    if (outcome.kind === 'failed') {
      if (queue.isEmpty()) throw outcome.error;
      queue.pushFailed(outcome.error);
      break;
    }
    if (outcome.kind === 'not-started') break;
    queue.emit(outcome.value);
  }
}

/** Runs consecutive native reads while eligible no-write approval calls wait; mutations and order-dependent calls remain serialized. */
export async function dispatchWithParallelReads(
  calls: readonly ToolCall[],
  options: ParallelDispatchOptions,
): Promise<void> {
  const {
    context,
    toolRegistry,
    messages,
    failureTracker,
    post,
    dispatchSerial,
    dispatchBuffered,
  } = options;
  const queue = createHeldDispatchQueue(messages, failureTracker, post);

  let callIndex = 0;
  let pendingCheck: ParallelReadCheck | undefined;
  try {
    while (callIndex < calls.length) {
      const call = calls[callIndex];
      const check = context.signal?.aborted
        ? { eligible: false }
        : (pendingCheck ?? (await checkParallelReadCall(call, context, toolRegistry)));
      pendingCheck = undefined;
      if (
        !check.eligible &&
        call.function.name === 'web_fetch' &&
        canParkForApproval(call, toolRegistry, context)
      ) {
        const group = buildWebFetchGroup(calls, callIndex);
        // The first member waits for earlier work; members in this group start
        // together and keep their results in the existing held queue.
        await queue.drainHeld();
        for (const member of group) {
          const effects = createBufferedToolDispatchEffects(messages);
          queue.hold(effects, () => dispatchBuffered(member, undefined, effects));
        }
        callIndex += group.length;
        continue;
      }
      if (!check.eligible) {
        // A boundary call keeps its position: anything parked ahead of it runs first.
        await queue.drainHeld();
        if (canParkForApproval(call, toolRegistry, context)) {
          const effects = createBufferedToolDispatchEffects(messages);
          queue.hold(effects, () => dispatchBuffered(call, check.approval, effects));
        } else {
          await dispatchSerial(call, check.approval);
        }
        callIndex += 1;
        continue;
      }

      const collected = await collectParallelReadRun(
        calls,
        callIndex,
        check,
        context,
        toolRegistry,
      );
      pendingCheck = collected.pendingCheck;
      await executeParallelReadRun(collected.run, options, queue);
      callIndex = collected.nextIndex;
    }
    // The round can end with a parked call still in `held`, and that parked call can
    // have failed. Draining inside the `try` is what routes its error through
    // `drainHeldQuietly` below, so every OTHER held result still commits.
    await queue.drainHeld();
  } catch (error) {
    // A parked call still owes the model a tool-result row: commit whatever the
    // parked calls produced before this error propagates.
    await queue.drainHeldQuietly();
    throw error;
  }
}

/**
 * Park only calls that can raise a card and declare no mutation within a read-only permission tier; never park `unknownEffects` tools. This excludes `shell` and `desktop_press`, and preserves write/read ordering while allowing up to three distinct-host `web_fetch` calls together.
 */
function canParkForApproval(
  call: ToolCall,
  toolRegistry: ToolRegistry,
  context: ToolDispatchRoundContext,
): boolean {
  if (context.signal?.aborted) return false;
  const reg = toolRegistry.get(call.function.name);
  if (!reg) return false;
  if (reg.mutation !== undefined || reg.workspaceStateMutation === true) return false;
  // A declared tier is only evidence when the tool declares it. `mcpBridge.ts`
  // gives an unlisted MCP tool `read` because Forge cannot know what that server
  // does with the call, so parking one can start a write early and let the next
  // read in the round answer from before it (BL-046).
  if (reg.unknownEffects === true) return false;
  if (!READ_ONLY_PERMISSIONS.has(reg.permission)) return false;
  return reg.approval !== undefined || reg.reachesOut !== undefined;
}

type ParallelBatchOutcome<T> =
  | { kind: 'completed'; value: T }
  | { kind: 'failed'; error: unknown }
  | { kind: 'not-started' };

/** Runs a consecutive read-only run with at most ten active calls. */
async function runParallelReadBatch<T, R>(
  calls: readonly T[],
  signal: AbortSignal | undefined,
  execute: (call: T, index: number) => Promise<R>,
): Promise<ParallelBatchOutcome<R>[]> {
  const outcomes: Array<ParallelBatchOutcome<R> | undefined> = new Array(calls.length);
  let nextIndex = 0;
  let stoppedByFailure = false;
  const worker = async (): Promise<void> => {
    while (!signal?.aborted && !stoppedByFailure) {
      const index = nextIndex++;
      if (index >= calls.length) return;
      try {
        outcomes[index] = { kind: 'completed', value: await execute(calls[index], index) };
      } catch (error) {
        outcomes[index] = { kind: 'failed', error };
        stoppedByFailure = true;
        return;
      }
    }
  };
  const workerCount = Math.min(MAX_PARALLEL_READ_CALLS, calls.length);
  await Promise.all(Array.from({ length: workerCount }, worker));

  // Unstarted calls use the same dispatcher; its aborted-signal branch records the serial cancellation result.
  for (let index = 0; index < calls.length; index += 1) {
    if (outcomes[index] !== undefined) continue;
    if (signal?.aborted && !stoppedByFailure) {
      try {
        outcomes[index] = { kind: 'completed', value: await execute(calls[index], index) };
      } catch (error) {
        outcomes[index] = { kind: 'failed', error };
        stoppedByFailure = true;
      }
    } else {
      outcomes[index] = { kind: 'not-started' };
    }
  }
  return outcomes.map((outcome) => outcome ?? { kind: 'not-started' });
}
