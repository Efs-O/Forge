/** Shared settled listeners and worker wake suppression state for chat turns. */
import type { ForgeRequestOutcome } from '../sidebar/turn/turnOutcome';
import type { MidTurnTellOrigin } from '../agent/MidTurnInbox';
import type { ConversationRuntime } from '../sidebar/conversation/sessionTypes';
import { getLogger } from '../util/logger';

const logger = getLogger();

export type ConversationSettledListener = (
  conversationId: string,
  outcome: ForgeRequestOutcome,
) => void | Promise<void>;

const conversationSettledListeners = new Set<ConversationSettledListener>();

/** Subscribe to the point where one conversation's full request chain settles. */
export function subscribeConversationSettled(listener: ConversationSettledListener): {
  dispose(): void;
} {
  conversationSettledListeners.add(listener);
  return { dispose: () => conversationSettledListeners.delete(listener) };
}

/** Notify every settled listener without allowing one observer to reject a send. */
export async function notifyConversationSettled(
  conversationId: string,
  outcome: ForgeRequestOutcome,
): Promise<void> {
  for (const listener of [...conversationSettledListeners]) {
    try {
      await listener(conversationId, outcome);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logger.error(`[SendPipeline] final outcome listener failed: ${detail}`);
    }
  }
}

const NOTICE_PREFIX = '[Forge notice] Worker chat "';
const NOTICE_MIDDLE = '" (';
const NOTICE_SUFFIX = '. Read it with message_chat view.';

/**
 * Workers whose first answer is being read back as the tool result of the
 * `message_chat action:new` that opened them (`AGENT_HANDOFF_SIMPLIFY_PLAN.md`
 * C3). The wake exists to tell an opener "your worker has something for you";
 * when the opener is already sitting on that answer, a second copy of it is a
 * second turn for a job that has no owner to read it.
 *
 * In memory only — the ledger row for this artifact says so — and cleared when
 * the wait ends by answer, by any outcome kind, or by the parent's abort, in a
 * `finally`. A process that dies mid-wait loses the mark, and the worker then
 * wakes its opener as today: a duplicate at worst, never a lost answer.
 */
const awaitedWorkers = new Set<string>();

export const workerWakeSuppression = {
  suppress(workerId: string): void {
    awaitedWorkers.add(workerId);
  },
  clear(workerId: string): void {
    awaitedWorkers.delete(workerId);
  },
  isSuppressed(workerId: string): boolean {
    return awaitedWorkers.has(workerId);
  },
};

/**
 * Per-conversation "was this chain STARTED by an origin-carrying message" mark
 * (L2-a, 2026-12-18). `runSendChain` sets it when a chain starts; the worker
 * wake reads and clears it when that chain settles. The stored messages cannot
 * answer this — a chain has no boundary in the transcript — so the mark lives
 * in memory only (the plan's ledger row says so): a host that dies mid-chain
 * loses it and the next chain sets it again, costing at most one missed wake.
 */
const chainStartOrigins = new Map<string, boolean>();

export const chainStartOrigin = {
  mark(conversationId: string, startedByOrigin: boolean): void {
    chainStartOrigins.set(conversationId, startedByOrigin);
  },
  take(conversationId: string): boolean | undefined {
    const started = chainStartOrigins.get(conversationId);
    chainStartOrigins.delete(conversationId);
    return started;
  },
};

/** What an awaited worker wait can end on: the settled outcome, or the parent's
 *  abort, which is the one thing that can end it before the worker settles. */
export type AwaitedWorkerTurn = ForgeRequestOutcome | { kind: 'aborted' };

/**
 * Resolve when this conversation's full request chain settles, or when the
 * parent's abort signal fires — whichever happens first, with no timer of its
 * own (`UnattendedJobMeta` has no timeout, and a relayed bus turn is unattended
 * too, so the parent turn is the only bound there).
 *
 * `dispose()` must run whatever the outcome: an undisposed listener is a closure
 * over this chat that outlives it.
 */
export function awaitConversationSettled(
  conversationId: string,
  signal?: AbortSignal,
): { promise: Promise<AwaitedWorkerTurn>; dispose(): void } {
  let finish: (value: AwaitedWorkerTurn) => void = () => {};
  const promise = new Promise<AwaitedWorkerTurn>((resolve) => {
    finish = resolve;
  });
  const subscription = subscribeConversationSettled((settledId, outcome) => {
    if (settledId === conversationId) finish(outcome);
  });
  const onAbort = (): void => finish({ kind: 'aborted' });
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  return {
    promise,
    dispose: () => {
      subscription.dispose();
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

function wakeText(worker: ConversationRuntime, outcome: 'completed' | 'failed'): string {
  const workerId = worker.id.slice(0, 80);
  const fixedLength =
    NOTICE_PREFIX.length +
    NOTICE_MIDDLE.length +
    workerId.length +
    NOTICE_SUFFIX.length +
    outcome.length +
    2;
  const title = worker.title.slice(0, Math.max(0, 299 - fixedLength));
  return `${NOTICE_PREFIX}${title}${NOTICE_MIDDLE}${workerId}) ${outcome}${NOTICE_SUFFIX}`;
}

/** Notify the chat that opened a worker when its complete send chain settles. */
export function createWorkerChatWake(deps: {
  openConversations: () => readonly ConversationRuntime[];
  routeInternal: (text: string, id: string, origin: MidTurnTellOrigin) => void;
  logDrop?: (message: string) => void;
}): ConversationSettledListener {
  return (conversationId, outcome) => {
    // L2-a: only chains the opener (or Forge itself) started wake it. The mark
    // was set when this chain started and is read-and-cleared here; a chain the
    // owner typed into carries no origin, so its answer stays in the worker
    // even when an origin-carrying tell landed mid-chain. Every other settled
    // listener and `awaitConversationSettled` still fire for those chains.
    if (chainStartOrigin.take(conversationId) !== true) return;
    const conversations = deps.openConversations();
    const worker = conversations.find((conversation) => conversation.id === conversationId);
    if (!worker) return;
    const openerId = worker.opened_by;
    if (!openerId || (outcome.kind !== 'completed' && outcome.kind !== 'failed')) return;
    // C3: this worker's answer is already in its opener's hands as the result of
    // the `new` that opened it, so the wake would be the same text twice.
    if (workerWakeSuppression.isSuppressed(worker.id)) return;
    if (!conversations.some((conversation) => conversation.id === openerId)) {
      const message = `[worker-chat-wake] dropped worker ${worker.id}: opener ${openerId} is no longer open`;
      if (deps.logDrop) deps.logDrop(message);
      else logger.info(message);
      return;
    }
    // new_chat always creates a fresh id, so opener edges are acyclic; pending
    // wake coalescing and message_chat's send limit bound repeated supervision.
    deps.routeInternal(wakeText(worker, outcome.kind), openerId, {
      kind: 'worker-wake',
      workerId: worker.id,
    });
  };
}

/** Register the worker wake on the shared conversation-chain settled event. */
export function registerWorkerChatWake(deps: {
  openConversations: () => readonly ConversationRuntime[];
  routeInternal: (text: string, id: string, origin: MidTurnTellOrigin) => void;
  logDrop?: (message: string) => void;
}): { dispose(): void } {
  return subscribeConversationSettled(createWorkerChatWake(deps));
}
