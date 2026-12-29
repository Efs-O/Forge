import { randomUUID } from 'crypto';
import type {
  RemoteBinding,
  RemoteExecutionState,
  RemoteOutboxRecord,
  RemoteRequestRecord,
} from './types';
import {
  EMPTY_REMOTE_STATE,
  RemoteStateSchema,
  type RemoteSelection,
  type RemoteStoreState,
  type WorkspaceHandoff,
} from './RemoteStoreSchemas';
import { bindingsForConversation, bindingsForWorkspace } from './remoteBindingQueries';
import {
  openRemoteState,
  readRemoteState,
  withRemoteStateLock,
  writeRemoteStateFile,
} from './remoteStateFile';
import {
  claimBindAndComplete,
  peekClaimable,
  failUnclaimedHandoff,
  hasPendingHandoff,
  replaceHandoffForChat,
  type HandoffInput,
} from './RemoteHandoffState';
import {
  cancelQueuedInDraft,
  claimMidTurnTellInDraft,
  claimNextInDraft,
  markRunningInDraft,
  setRequestStateInDraft,
  compareQueuedRequests,
} from './remoteQueueOrdering';
import {
  findSelection,
  newSelectionToken,
  removeSelection,
  replaceSelection,
} from './RemoteSelectionState';
import { pruneRemoteState, trimRequestsToRecordCap } from './remoteStateRetention';
import { finishRequestInDraft, type RemoteRequestFinishPayload } from './remoteRequestOutcome';
import { appendHostNotification, updateOutboxStates } from './remoteOutboxDraft';
import { recoverDeadClaims, recoverInterruptedRemoteState } from './remoteClaimLiveness';
import {
  abandonedForChat as queryAbandonedForChat,
  outboxHealth as queryOutboxHealth,
  pendingForChat as queryPendingForChat,
  pendingOutbox as queryPendingOutbox,
  requestHealth as queryRequestHealth,
  requestHealthForConversation as queryRequestHealthForConversation,
} from './remoteStoreQueries';

export { remoteDedupKey } from './remoteStoreQueries';

/** One class, one shared durable file: past 350 lines everything here is the persistence boundary and the wrappers over the draft modules that own the transitions. */
export class RemoteRequestStore {
  private state: RemoteStoreState = structuredClone(EMPTY_REMOTE_STATE);
  private mutationTail: Promise<void> = Promise.resolve();
  private loaded = false;
  private readonly claimOwners = new Map<
    RemoteRequestRecord['channel'],
    NonNullable<RemoteRequestRecord['claimOwner']>
  >();

  constructor(
    private readonly filePath: string,
    private readonly legacyFilePath?: string,
  ) {}

  async load(): Promise<void> {
    if (this.loaded) return;
    this.state = await openRemoteState(this.filePath, this.legacyFilePath);
    await this.mutate((draft) => recoverInterruptedRemoteState(draft, this.filePath));
    this.loaded = true;
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  setClaimOwner(
    channel: RemoteRequestRecord['channel'],
    owner: NonNullable<RemoteRequestRecord['claimOwner']> | undefined,
  ): void {
    if (owner) this.claimOwners.set(channel, owner);
    else this.claimOwners.delete(channel);
  }

  blocksConversationEviction(conversationId: string): boolean {
    return (
      this.bindingsForConversation(conversationId).length > 0 ||
      this.queued(conversationId).length > 0
    );
  }

  getByDedupKey(key: string): RemoteRequestRecord | undefined {
    return this.state.requests.find((request) => request.dedupKey === key);
  }

  getRequest(id: string): RemoteRequestRecord | undefined {
    return this.state.requests.find((request) => request.id === id);
  }

  setAgentSession(id: string, sessionId: string): Promise<void> {
    const current = this.state.requests.find((item) => item.id === id);
    if (current) current.senderSessionId = sessionId;
    return this.mutate((draft) => {
      const request = draft.requests.find((item) => item.id === id);
      if (request) request.senderSessionId = sessionId;
    });
  }
  contactRead<T>(reader: (state: RemoteStoreState) => T): T {
    return reader(this.state);
  }

  contactMutate<T>(mutator: (draft: RemoteStoreState) => T): Promise<T> {
    let result!: T;
    return this.mutate((draft) => (result = mutator(draft))).then(() => result);
  }

  queued(conversationId?: string, channel?: RemoteRequestRecord['channel']): RemoteRequestRecord[] {
    return this.state.requests
      .filter(
        (request) =>
          request.state === 'queued' &&
          (conversationId === undefined || request.conversationId === conversationId) &&
          (channel === undefined || request.channel === channel),
      )
      .sort(compareQueuedRequests);
  }

  pendingOutbox(channel?: RemoteOutboxRecord['channel']): RemoteOutboxRecord[] {
    return queryPendingOutbox(this.state, channel);
  }

  outboxHealth(): { pending: number; sending: number; abandoned: number } {
    return queryOutboxHealth(this.state);
  }

  requestHealth(): { queued: number; running: number; unknown: number } {
    return queryRequestHealth(this.state);
  }

  requestHealthForConversation(conversationId: string) {
    return queryRequestHealthForConversation(this.state, conversationId);
  }

  /** One chat's replies still waiting to be delivered; other chats are not counted. */
  pendingForChat(channel: RemoteOutboxRecord['channel'], chatId: string): number {
    return queryPendingForChat(this.state, channel, chatId);
  }

  /** One chat's abandoned replies in the last `ABANDONED_WINDOW_MS`; other chats are not counted. */
  abandonedForChat(
    channel: RemoteOutboxRecord['channel'],
    chatId: string,
    now: number = Date.now(),
  ): number {
    return queryAbandonedForChat(this.state, channel, chatId, now);
  }

  binding(channel: string, chatId: string): RemoteBinding | undefined {
    return this.state.bindings.find((item) => item.channel === channel && item.chatId === chatId);
  }

  bindingsForConversation(
    conversationId: string,
    channel?: RemoteBinding['channel'],
  ): RemoteBinding[] {
    return bindingsForConversation(this.state.bindings, conversationId, channel);
  }

  bindingsForWorkspace(workspaceId: string, channel?: RemoteBinding['channel']): RemoteBinding[] {
    return bindingsForWorkspace(this.state.bindings, workspaceId, channel);
  }

  /** A host notification with no backing request (e.g. compaction progress).
   *  Durable write only: the caller (RemoteController) must kick delivery. */
  async notifyOutbox(
    channel: RemoteOutboxRecord['channel'],
    chatId: string,
    text: string,
    options?: Pick<
      RemoteOutboxRecord,
      'ephemeral' | 'speedLine' | 'media' | 'telegramReply' | 'conversationId'
    >,
  ): Promise<void> {
    await this.mutate((draft) => appendHostNotification(draft, channel, chatId, text, options));
  }

  async coalesceOutbox(
    ids: readonly string[],
    state: Extract<RemoteOutboxRecord['state'], 'pending' | 'coalesced'> = 'coalesced',
  ): Promise<void> {
    await this.mutate((draft) => updateOutboxStates(draft, ids, state));
  }

  async setBinding(binding: RemoteBinding): Promise<void> {
    await this.mutate((draft) => {
      draft.bindings = draft.bindings.filter(
        (item) => item.channel !== binding.channel || item.chatId !== binding.chatId,
      );
      draft.bindings.push(binding);
    });
  }

  async issueSelection(
    channel: RemoteBinding['channel'],
    chatId: string,
    kind: RemoteSelection['kind'],
    values: string[],
    ttlMs: number,
  ): Promise<string> {
    const issuedAt = Date.now();
    const token = newSelectionToken();
    await this.mutate((draft) => {
      draft.selections = replaceSelection(draft.selections, {
        channel,
        chatId,
        kind,
        token,
        values,
        issuedAt,
        expiresAt: issuedAt + ttlMs,
      });
    });
    return token;
  }

  selection(
    channel: RemoteBinding['channel'],
    chatId: string,
    kind: RemoteSelection['kind'],
    token?: string,
  ): RemoteSelection | undefined {
    const item = findSelection(this.state.selections, { channel, chatId, kind }, token, Date.now());
    return item && structuredClone(item);
  }

  async clearSelection(
    channel: RemoteBinding['channel'],
    chatId: string,
    kind: RemoteSelection['kind'],
    token: string,
  ): Promise<boolean> {
    let removed = false;
    await this.mutate((draft) => {
      const result = removeSelection(draft.selections, { channel, chatId, kind }, token);
      draft.selections = result.selections;
      removed = result.removed;
    });
    return removed;
  }

  /** Returns the id so the source window can later ask who claimed it. */
  async beginWorkspaceHandoff(handoff: HandoffInput): Promise<string> {
    const id = randomUUID();
    await this.mutate((draft) => {
      const list = draft.workspaceHandoffs;
      draft.workspaceHandoffs = replaceHandoffForChat(list, handoff, Date.now(), id);
    });
    return id;
  }

  /** Written by another window, so callers `refresh()` first. */
  hasPendingWorkspaceHandoff(workspaceId: string): boolean {
    return hasPendingHandoff(this.state.workspaceHandoffs, workspaceId, Date.now());
  }

  /**
   * The handoffs this window may take, read **without** claiming them, so the
   * target window can open the conversation it intends to bind before any
   * durable change lands.
   */
  peekWorkspaceHandoffs(workspaceId: string): WorkspaceHandoff[] {
    return peekClaimable(this.state.workspaceHandoffs, workspaceId, Date.now());
  }

  /**
   * Claims, binds and completes one handoff in one write, re-checking
   * claimability inside the lock, so two windows on one folder cannot both
   * claim. Omitting `binding` is the case where no chat could be opened here —
   * the switch still happened, so the source must not roll it back.
   */
  async claimAndBindWorkspaceHandoff(
    id: string,
    workspaceId: string,
    binding?: RemoteBinding,
  ): Promise<{ ok: true; handoff: WorkspaceHandoff } | { ok: false }> {
    let outcome: { ok: true; handoff: WorkspaceHandoff } | { ok: false } = { ok: false };
    await this.mutate((draft) => {
      const taken = claimBindAndComplete(draft, id, workspaceId, Date.now(), binding);
      if (taken.ok) outcome = taken;
    });
    return outcome;
  }

  /** The source window undoing a switch whose target never came up. Rereads
   *  inside the mutation, so a claim already on disk wins. */
  async failUnclaimedWorkspaceHandoff(id: string): Promise<'failed' | 'claimed' | 'gone'> {
    let outcome: 'failed' | 'claimed' | 'gone' = 'gone';
    await this.mutate((draft) => {
      outcome = failUnclaimedHandoff(draft.workspaceHandoffs, id, Date.now());
    });
    return outcome;
  }

  async enqueue(record: RemoteRequestRecord): Promise<boolean> {
    let inserted = false;
    await this.mutate((draft) => {
      if (draft.requests.some((item) => item.dedupKey === record.dedupKey)) return;
      draft.requests.push(record);
      inserted = true;
      trimRequestsToRecordCap(draft);
    });
    return inserted;
  }

  async markRunning(id: string): Promise<void> {
    const channel = this.getRequest(id)?.channel;
    await this.mutate((draft) =>
      markRunningInDraft(draft.requests, id, channel ? this.claimOwners.get(channel) : undefined),
    );
  }

  async claimNext(
    conversationId: string,
    channel: RemoteRequestRecord['channel'],
  ): Promise<RemoteRequestRecord | undefined> {
    let claimedId: string | undefined;
    await this.mutate((draft) => {
      claimedId = claimNextInDraft(
        draft.requests,
        conversationId,
        channel,
        this.claimOwners.get(channel),
      );
    });
    return claimedId ? this.getRequest(claimedId) : undefined;
  }

  /** Reconcile before a new transport lease is acquired, under the state lock. */
  async reconcileDeadClaims(): Promise<void> {
    await this.mutate((draft) => recoverDeadClaims(draft, this.filePath));
  }

  /**
   * Re-queue one channel's outbox items still marked `sending`, under the state
   * lock, and report how many. Only a window that already holds that channel's
   * lease may call it: `sending` means somebody is mid-send, and start-up
   * reconciliation is the only other place those are reset — so a window taking
   * the lease over from one that died there would otherwise never resend them.
   * Scoped to the channel, because another live window may be sending its own.
   */
  async requeueSendingOutbox(channel: RemoteOutboxRecord['channel']): Promise<number> {
    let requeued = 0;
    await this.mutate((draft) => {
      for (const item of draft.outbox) {
        if (item.channel !== channel || item.state !== 'sending') continue;
        item.state = 'pending';
        item.updatedAt = Date.now();
        requeued += 1;
      }
    });
    return requeued;
  }

  async requeue(id: string): Promise<void> {
    await this.mutate((draft) => setRequestStateInDraft(draft.requests, id, 'queued'));
  }

  /** Atomically claim one queued request as a mid-turn tell (Phase 3); see `claimMidTurnTellInDraft`. */
  async claimMidTurnTell(id: string): Promise<RemoteRequestRecord | undefined> {
    let claimed: RemoteRequestRecord | undefined;
    await this.mutate((draft) => {
      const channel = draft.requests.find((item) => item.id === id)?.channel;
      claimed = claimMidTurnTellInDraft(
        draft.requests,
        id,
        channel ? this.claimOwners.get(channel) : undefined,
      );
    });
    return claimed;
  }

  async cancelQueued(conversationId: string, requestIds?: ReadonlySet<string>): Promise<number> {
    let cancelled = 0;
    await this.mutate((draft) => {
      cancelled = cancelQueuedInDraft(draft.requests, conversationId, requestIds);
    });
    return cancelled;
  }

  async finish(
    id: string,
    state: Extract<RemoteExecutionState, 'completed' | 'failed' | 'cancelled'>,
    payload: RemoteRequestFinishPayload,
  ): Promise<void> {
    await this.mutate((draft) => finishRequestInDraft(draft, id, state, payload));
  }

  async markOutbox(id: string, state: RemoteOutboxRecord['state']): Promise<void> {
    await this.mutate((draft) => {
      const item = draft.outbox.find((candidate) => candidate.id === id);
      if (!item) return;
      item.state = state;
      item.updatedAt = Date.now();
      if (state === 'sending') item.attempts += 1;
    });
  }

  async recordTelegramReplyPart(id: string, index: number, messageId: string): Promise<void> {
    await this.mutate((draft) => {
      const part = draft.outbox.find((item) => item.id === id)?.telegramReply?.[index];
      if (!part) throw new Error('Forge Telegram reply part is missing.');
      part.messageId = messageId;
    });
  }

  async setCursor(key: string, value: string): Promise<void> {
    await this.mutate((draft) => {
      draft.cursors[key] = value;
    });
  }

  cursor(key: string): string | undefined {
    return this.state.cursors[key];
  }

  async beginControlEvent(dedupKey: string): Promise<'admitted' | 'completed' | 'unknown'> {
    let result: 'admitted' | 'completed' | 'unknown' = 'admitted';
    await this.mutate((draft) => {
      const existing = draft.controlReceipts.find((item) => item.dedupKey === dedupKey);
      if (existing) {
        result = existing.state === 'completed' ? 'completed' : 'unknown';
        return;
      }
      draft.controlReceipts.push({ dedupKey, state: 'pending', updatedAt: Date.now() });
    });
    return result;
  }

  async finishControlEvent(dedupKey: string): Promise<void> {
    await this.mutate((draft) => {
      const receipt = draft.controlReceipts.find((item) => item.dedupKey === dedupKey);
      if (!receipt) throw new Error('Forge remote control receipt is missing.');
      receipt.state = 'completed';
      receipt.updatedAt = Date.now();
    });
  }

  async discardControlEvent(dedupKey: string): Promise<void> {
    await this.mutate((draft) => {
      draft.controlReceipts = draft.controlReceipts.filter((item) => item.dedupKey !== dedupKey);
    });
  }

  async refresh(): Promise<void> {
    const operation = this.mutationTail.then(() => this.reload());
    // The chain must not reject behind the caller's back; the returned
    // `operation` is what surfaces this error, so swallowing it here adds
    // nothing to report.
    this.mutationTail = operation.catch(() => undefined);
    return operation;
  }

  /** Settles every queued write, so a window about to die has nothing in flight. */
  async drainMutations(): Promise<void> {
    await this.mutationTail;
  }

  private async reload(): Promise<void> {
    this.state = (await readRemoteState(this.filePath)) ?? this.state;
  }

  /** Windows share the file: each write starts from disk, or a cursor save
   *  would erase another window's writes (a handoff it claimed). */
  private mutate(mutator: (draft: RemoteStoreState) => void): Promise<void> {
    const operation = this.mutationTail.then(async () => {
      await withRemoteStateLock(this.filePath, async () => {
        await this.reload();
        const draft = structuredClone(this.state);
        mutator(draft);
        pruneRemoteState(draft);
        RemoteStateSchema.parse(draft);
        await writeRemoteStateFile(this.filePath, JSON.stringify(draft));
        this.state = draft;
      });
    });
    // The chain must not reject behind the caller's back; the returned
    // `operation` is what surfaces this error, so swallowing it here adds
    // nothing to report.
    this.mutationTail = operation.catch(() => undefined);
    return operation;
  }
}
