import { CONVERSATION_BUSY_ERROR, CONVERSATION_GONE_ERROR } from '../chat/chatErrors';
import type {
  HostActivity,
  HostAgentRouting,
  HostContext,
  HostSending,
} from '../sidebar/hostFacadeRoles';
import { getLogger } from '../util/logger';
import type { RemoteAgentProgress } from './RemoteAgentProgress';
import type { RemoteAttachmentStore } from './RemoteAttachmentStore';
import type { RemoteAuth } from './RemoteAuth';
import type { RemoteOutboxDelivery } from './RemoteOutboxDelivery';
import { withConversationIdentity } from './RemoteReplyIdentity';
import { settleRemoteClaim } from './remoteClaimSettle';
import { openProgressBubble } from './remoteProgressOpen';
import { REACTION_ACCEPTED, REACTION_COMPLETED } from './telegramReactions';
import type { RemoteRequestStore } from './RemoteRequestStore';
import type { RemoteChannel } from './types';
import { agentDisplayName } from '../agentMesh/links/chatAgentLinks';
import { abortableSleep } from '../util/abortableSleep';
import { logDetachedRejection } from '../util/detachedPromise';

const log = getLogger();
type ProgressOutcome = 'completed' | 'cancelled' | 'failed' | 'queued';

export interface RemoteQueueDrainDeps {
  signal: AbortSignal;
  channel: RemoteChannel;
  store: RemoteRequestStore;
  /** Only the pairing check the drain makes, not the whole class. */
  auth: Pick<RemoteAuth, 'canDeliver'>;
  /** The members the drain drives; `hostFacadeRoles.ts` exists so a consumer
   *  names its own seam instead of taking the whole facade. */
  host: Pick<
    HostAgentRouting & HostContext & HostSending & HostActivity,
    'askAgent' | 'getAgentLink' | 'status' | 'send' | 'contextBudget' | 'takeTurnSpeedLine'
  >;
  workspaceName?: string | undefined;
  progress: RemoteAgentProgress;
  outbox: RemoteOutboxDelivery;
  activeConversations: Set<string>;
  attachmentStore: () => RemoteAttachmentStore | undefined;
  isBusy: (conversationId: string) => boolean;
  onError?: (message: string) => void;
}

type ClaimedRequest = NonNullable<Awaited<ReturnType<RemoteRequestStore['claimNext']>>>;
type PersistResult = (write: () => Promise<void>) => Promise<boolean>;

/** Execute one transport's durable queue until it is empty, locked, or stopped. */
export async function drainRemoteQueue(
  conversationId: string,
  deps: RemoteQueueDrainDeps,
): Promise<void> {
  const persistResult: PersistResult = (write) =>
    settleRemoteClaim(write, deps.signal, (message) => {
      log.warn(message);
      deps.onError?.(message);
    });
  while (!deps.signal.aborted) {
    if (deps.isBusy(conversationId)) {
      await abortableSleep(250, deps.signal);
      continue;
    }
    const first = deps.store.queued(conversationId, deps.channel.name)[0];
    if (!first) return;
    if (!(await deps.auth.canDeliver(first.channel, first.chatId))) return;
    if (!isRequestBound(deps.store, first)) return;
    const next = await deps.store.claimNext(conversationId, deps.channel.name);
    if (!next) {
      if (deps.store.queued(conversationId, deps.channel.name).length === 0) return;
      await abortableSleep(250, deps.signal);
      continue;
    }
    await deps.channel.retireQueuedReceipt?.(next.id);
    if (
      deps.signal.aborted ||
      !(await deps.auth.canDeliver(next.channel, next.chatId)) ||
      !isRequestBound(deps.store, next)
    ) {
      await persistResult(() => deps.store.requeue(next.id));
      return;
    }

    deps.activeConversations.add(conversationId);
    reactToPrompt(deps, next, REACTION_ACCEPTED);
    log.info(
      `[remote:${next.channel}] request ${next.id} starting on ${next.conversationId}` +
        `${next.priority === 'steer' ? ' (steer)' : ''}; context=${formatBudget(
          deps.host.contextBudget?.(next.conversationId),
        )}`,
    );
    const step = next.sessionTarget
      ? await runLinkedAgentRequest(next, next.sessionTarget, conversationId, deps, persistResult)
      : await runForgeTurnRequest(next, conversationId, deps, persistResult);
    if (step === 'stop') return;
    deps.outbox.kick();
  }
}

async function runLinkedAgentRequest(
  next: ClaimedRequest,
  target: NonNullable<ClaimedRequest['sessionTarget']>,
  conversationId: string,
  deps: RemoteQueueDrainDeps,
  persistResult: PersistResult,
): Promise<'continue' | 'stop'> {
  const name = agentDisplayName(target);
  const linkedBefore = deps.host.getAgentLink(next.conversationId, target);
  const chatTitle =
    deps.host.status().conversations.find((item) => item.id === next.conversationId)?.title ??
    next.conversationId;
  const sessionTitle = linkedBefore?.title ?? `Forge · ${chatTitle}`;
  try {
    let linkedSessionWrite: Promise<void> | undefined;
    let acceptanceNotice: Promise<unknown> | undefined;
    const result = await deps.host.askAgent(
      next.conversationId,
      {
        agent: target,
        message: next.text,
        origin: { kind: 'owner', channel: 'telegram' },
      },
      deps.signal,
      (link) => {
        linkedSessionWrite = deps.store.setAgentSession(next.id, link.sessionId);
        void linkedSessionWrite.catch((error: unknown) => {
          const message = `Remote exchange ${next.id} could not persist its linked session: ${String(error)}`;
          if (deps.onError) deps.onError(message);
          else log.error(message);
        });
      },
      () => {
        if (!isRequestBound(deps.store, next)) return;
        acceptanceNotice = deps.channel
          .send(next.chatId, `✓ ${name} received it`, { signal: deps.signal })
          .catch((error: unknown) => {
            const message = `Remote exchange ${next.id} receipt could not be sent: ${String(error)}`;
            try {
              if (deps.onError) deps.onError(message);
              else log.error(message);
            } catch (reportError) {
              log.error(`${message}; error reporter failed: ${String(reportError)}`);
            }
          });
      },
    );
    await linkedSessionWrite;
    await acceptanceNotice;
    // The answer text comes first: 👍 may only land when the record below
    // finishes as 'completed', and a completed status with an empty answer
    // records as 'failed' — the reaction must not claim otherwise.
    const answerText = result.status === 'completed' ? result.finalText.trim() : '';
    if (answerText) reactToPrompt(deps, next, REACTION_COMPLETED);
    if (!answerText && isRequestBound(deps.store, next)) {
      await deps.channel.send(
        next.chatId,
        `✗ ${result.error ?? 'The linked session returned no answer.'}`.slice(0, 3_500),
        { signal: deps.signal },
      );
    }
    const persisted = await persistResult(() =>
      deps.store.finish(next.id, answerText ? 'completed' : 'failed', {
        finalText: answerText,
        ...(!answerText ? { error: result.error ?? 'The linked session returned no answer.' } : {}),
        notification: answerText
          ? `${name} (${result.sessionTitle || sessionTitle}) says: ${answerText}`
          : `${name} could not answer: ${result.error ?? 'The linked session returned no answer.'}`,
      }),
    );
    return persisted ? 'continue' : 'stop';
  } catch (err) {
    if (deps.signal.aborted) return 'stop';
    const error = err instanceof Error ? err.message : String(err);
    if (isRequestBound(deps.store, next)) {
      await deps.channel.send(next.chatId, `✗ ${error.slice(0, 3_500)}`, { signal: deps.signal });
    }
    const persisted = await persistResult(() =>
      deps.store.finish(next.id, 'failed', {
        error,
        notification: `${name} could not answer: ${error}`,
      }),
    );
    return persisted ? 'continue' : 'stop';
  } finally {
    deps.activeConversations.delete(conversationId);
  }
}

async function openForgeTurnBubble(
  next: ClaimedRequest,
  conversationId: string,
  deps: RemoteQueueDrainDeps,
): Promise<Awaited<ReturnType<typeof openProgressBubble>>> {
  // Always a plain status message edited in place. Opening checks auth again
  // after the request claim so a lock in that small window sends no bubble.
  const bubble = await openProgressBubble(
    deps.channel,
    next.chatId,
    'Forge: working…',
    deps.signal,
    () => deps.auth.canDeliver(next.channel, next.chatId),
  );
  if (bubble.kind === 'plain') {
    deps.progress.begin(conversationId, next.chatId, bubble.messageId, 'remote');
    if (bubble.error) deps.onError?.(`Forge remote progress could not fully open: ${bubble.error}`);
  } else if (bubble.error) {
    // Only a real fault is worth a warning. A transport that offers no
    // progress affordance at all is normal (and was silent before this
    // phase), so reporting it per request would flood the log.
    deps.onError?.(`Forge remote progress could not be opened: ${bubble.error}`);
  }
  return bubble;
}

async function runForgeTurnRequest(
  next: ClaimedRequest,
  conversationId: string,
  deps: RemoteQueueDrainDeps,
  persistResult: PersistResult,
): Promise<'continue' | 'stop'> {
  const bubble = await openForgeTurnBubble(next, conversationId, deps);
  let progressOutcome: ProgressOutcome = 'failed';
  let replyIds: ReadonlySet<string> | undefined;
  try {
    const attachmentStore = deps.attachmentStore();
    const promptAttachments = next.attachments?.filter(
      (attachment) => !attachment.mediaType.startsWith('audio/'),
    );
    const attachments = promptAttachments?.length
      ? await attachmentStore?.load(promptAttachments)
      : undefined;
    if (promptAttachments?.length && !attachments) {
      throw new Error('remote attachment sidecar is unavailable');
    }
    const outcome = await deps.host.send(conversationId, next.text, attachments, {
      remoteRequestId: next.id,
    });
    const settled = await settleForgeTurnOutcome({
      next,
      conversationId,
      bubbleDeclined: bubble.kind === 'declined',
      outcome,
      deps,
      persistResult,
    });
    progressOutcome = settled.progressOutcome;
    if (settled.progressOutcome === 'completed') reactToPrompt(deps, next, REACTION_COMPLETED);
    replyIds = settled.replyIds;
    if (settled.action === 'stop') return 'stop';
    if (settled.action === 'sleep') {
      await abortableSleep(250, deps.signal);
    }
    return 'continue';
  } catch (err) {
    progressOutcome = 'failed';
    const error = err instanceof Error ? err.message : String(err);
    const persisted = await persistResult(() =>
      deps.store.finish(next.id, 'failed', {
        error,
        notification: `Forge request failed: ${error}`,
      }),
    );
    return persisted ? 'continue' : 'stop';
  } finally {
    if (bubble.kind !== 'declined') {
      // The outbox owns reply bubbles. Any leftover progress is cleaned up
      // after the delivery attempt.
      const delivered = await deps.outbox.flush(next.chatId);
      await deps.progress.finish(
        conversationId,
        replyIds ? undefined : progressTerminalText(progressOutcome, delivered),
        replyIds,
      );
    }
    deps.activeConversations.delete(conversationId);
    log.info(
      `[remote:${next.channel}] request ${next.id} ${progressOutcome}; context=${formatBudget(
        deps.host.contextBudget?.(next.conversationId),
      )}`,
    );
  }
}

async function settleForgeTurnOutcome(params: {
  next: ClaimedRequest;
  conversationId: string;
  bubbleDeclined: boolean;
  outcome: Awaited<ReturnType<RemoteQueueDrainDeps['host']['send']>>;
  deps: RemoteQueueDrainDeps;
  persistResult: PersistResult;
}): Promise<{
  progressOutcome: ProgressOutcome;
  replyIds?: ReadonlySet<string>;
  action: 'continue' | 'sleep' | 'stop';
}> {
  const { next, conversationId, outcome, deps, persistResult } = params;
  if (outcome.kind === 'completed') {
    const notification = withConversationIdentity(deps.store, deps.host, next, outcome.finalText);
    // This turn's speed line, taken here rather than earlier: the answer is
    // delivered by this path only when no mirrored echo took it, and the
    // ledger hands a line out once so it cannot land on both.
    const speedLine = deps.host.takeTurnSpeedLine?.(conversationId);
    const telegramReply =
      next.channel === 'telegram' && !params.bubbleDeclined && notification
        ? deps.outbox.prepareTelegramReply(
            notification,
            speedLine,
            await deps.progress.telegramReplyTargets(conversationId),
          )
        : undefined;
    const persisted = await persistResult(() =>
      deps.store.finish(next.id, 'completed', {
        finalText: outcome.finalText,
        notification: notification ?? 'Forge request completed.',
        ...(notification ? { announceConversationId: next.conversationId } : {}),
        ...(speedLine ? { speedLine } : {}),
        ...(telegramReply ? { telegramReply } : {}),
      }),
    );
    if (!persisted) return { progressOutcome: 'completed', action: 'stop' };
    return {
      progressOutcome: 'completed',
      ...(telegramReply
        ? { replyIds: new Set(telegramReply.flatMap((part) => part.messageId ?? [])) }
        : {}),
      action: 'continue',
    };
  }
  if (outcome.kind === 'cancelled' || outcome.kind === 'interrupted') {
    const persisted = await persistResult(() =>
      deps.store.finish(next.id, 'cancelled', {
        ...(outcome.finalText ? { finalText: outcome.finalText } : {}),
        notification: [
          outcome.stopReason === 'config reload'
            ? 'Forge: request interrupted by a config reload. Send your request again to continue.'
            : outcome.stopReason === 'transport shutdown'
              ? 'Forge: request interrupted by transport shutdown. Send your request again to continue.'
              : 'Forge: request cancelled.',
          ...(deps.workspaceName ? [`Workspace: ${deps.workspaceName}`] : []),
          `Original request: ${next.text.replace(/\s+/g, ' ').trim().slice(0, 160)}`,
          ...(outcome.finalText ? ['', outcome.finalText] : []),
        ].join('\n'),
      }),
    );
    return { progressOutcome: 'cancelled', action: persisted ? 'continue' : 'stop' };
  }
  if (outcome.error === CONVERSATION_BUSY_ERROR) {
    const persisted = await persistResult(() => deps.store.requeue(next.id));
    return { progressOutcome: 'queued', action: persisted ? 'sleep' : 'stop' };
  }
  // A bound chat that has been closed is the one failure a phone owner can
  // act on but cannot diagnose: the sidebar's wording names "the queued
  // conversation", which is nothing on a handset, and the only useful
  // answer there is what to send next. The stored `error` keeps the
  // sidebar sentence, so the two surfaces do not disagree about what
  // happened — only the reply that has to be acted on is rewritten. Every
  // transport gets the same hint: `/new` and `/chats` are commands of the
  // remote surface, not of Telegram.
  const gone = outcome.error === CONVERSATION_GONE_ERROR;
  const persisted = await persistResult(() =>
    deps.store.finish(next.id, 'failed', {
      error: outcome.error,
      ...(outcome.finalText ? { finalText: outcome.finalText } : {}),
      notification: gone
        ? 'Forge: the chat this Telegram chat was bound to is closed. Send /new for a new chat, or /chats to pick an open one.'
        : `Forge request failed: ${outcome.error}`,
    }),
  );
  return { progressOutcome: 'failed', action: persisted ? 'continue' : 'stop' };
}

/**
 * Leave a reaction on the sender's own message: 👀 once the prompt is taken up,
 * 👍 when its turn finishes. Deliberately not awaited — a reaction is the last
 * thing on screen, not a step of the turn — and a refused call is reported once
 * per chat inside `telegramReactions.ts`, so it never reaches the turn.
 */
function reactToPrompt(deps: RemoteQueueDrainDeps, next: ClaimedRequest, emoji: string): void {
  logDetachedRejection(
    deps.channel.setReaction?.(next.chatId, next.providerMessageId, emoji, {
      signal: deps.signal,
    }),
    `remote: react to request ${next.id}`,
  );
}

/** Show terminal status unless a delivered completed answer already reports the outcome. */
function progressTerminalText(outcome: ProgressOutcome, delivered: boolean): string | undefined {
  if (outcome === 'completed') return delivered ? undefined : 'Forge: completed.';
  if (outcome === 'cancelled') return 'Forge: cancelled.';
  if (outcome === 'queued') return 'Forge: queued.';
  return 'Forge: failed.';
}

function formatBudget(budget: { used: number; max: number } | undefined): string {
  return budget && budget.max > 0 ? `${budget.used}/${budget.max}` : 'unavailable';
}

function isRequestBound(
  store: RemoteRequestStore,
  request: { channel: string; chatId: string; conversationId: string },
): boolean {
  return store.binding(request.channel, request.chatId)?.conversationId === request.conversationId;
}
