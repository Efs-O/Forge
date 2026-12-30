import type { ForgeHostFacade } from '../sidebar/ForgeHostFacade';
import type { RemoteAuth } from './RemoteAuth';
import type { RemoteRequestStore } from './RemoteRequestStore';
import {
  RemoteInboundEventSchema,
  type RemoteChannel,
  type EphemeralKind,
  type RemoteInboundDisposition,
  type RemoteInboundEvent,
} from './types';
import type { RemoteAuditLog } from './RemoteAuditLog';
import { logLostAuditRecord } from './RemoteAuditLog';
import { RemoteRateLimiter } from './RemoteRateLimiter';
import {
  armRemoteEphemeralMessage,
  ephemeralRejection,
  sendRemoteEphemeralMessage,
} from './RemoteEphemeralMessages';
import { createRemoteOutboxDelivery, RemoteOutboxDelivery } from './RemoteOutboxDelivery';
import { buildRemoteCommandDeps } from './remoteCommandDeps';
import { applyRemoteAuthGate } from './remoteAuthGate';
import { RemoteApprovalBridge } from './RemoteApprovalBridge';
import { RemoteQuestionBridge } from './RemoteQuestionBridge';
import type { RemoteBridgeDeps } from './remoteBridgeDeps';
import { CommandCleanupScheduler } from './CommandCleanupScheduler';
import { RemoteAgentProgress, CLOCK_INTERVAL_MS } from './RemoteAgentProgress';
import { RemoteBindingFollower } from './RemoteBindingFollower';
import { HostProgressOpener } from './remoteHostProgress';
import { RemoteNotificationFanout } from './RemoteNotificationFanout';
import type { RemotePromptAdmissionDeps } from './RemotePromptAdmission';
import { routeRemoteText } from './remoteTextRouting';
import { startRemoteSessionRecovery } from './RemoteSessionRecovery';
import { drainRemoteQueue } from './RemoteQueueDrain';
import { RemotePendingPrompt } from './RemotePendingPrompt';
import type { VoiceBridgeBundle } from './RemoteVoiceBridge';
import type { RemoteControllerOptions } from './remoteControllerOptions';
import type { RemoteControllerServices } from './remoteControllerServices';
import type { TelegramContactService } from './TelegramContactService';
import { RemoteAgentAsk } from './remoteAgentAsk';
import { dispatchAuthorizedRemoteEvent } from './remoteInboundDispatch';
export type { RemoteControllerOptions };
type HostNotificationArgs = Parameters<RemoteNotificationFanout['toConversation']>;
/** Durable transport-independent admission, FIFO execution, and notification. */
export class RemoteController {
  private readonly abort = new AbortController();
  private readonly drains = new Map<string, Promise<void>>();
  private subscription: { dispose(): void } | undefined;
  private accepting = false;
  private readonly activeConversations = new Set<string>();
  private readonly fanout: RemoteNotificationFanout;
  private rateLimiter: RemoteRateLimiter;
  /** Public so the jobs outbox watcher can kick delivery. */
  readonly outbox: RemoteOutboxDelivery;
  private readonly approvals: RemoteApprovalBridge;
  private readonly questions: RemoteQuestionBridge;
  private readonly progress: RemoteAgentProgress;
  private readonly bindingFollower: RemoteBindingFollower;
  /** Live draft previews shared by progress and Stop. */
  private readonly hostProgress: HostProgressOpener;
  private readonly pending = new RemotePendingPrompt();
  private readonly agentAsk = new RemoteAgentAsk();
  /** Best-effort deletion of processed owner commands from Telegram. */
  private readonly commandCleanup: CommandCleanupScheduler;
  private readonly sendTransientMessage: (chatId: string, text: string) => Promise<void>;
  armEphemeralMessage = (chatId: string, messageIds: string[], kind: EphemeralKind): void => {
    armRemoteEphemeralMessage(this.commandCleanup, chatId, messageIds, kind);
  };
  private progressSubscription: { dispose(): void } | undefined;
  private get promptDeps(): RemotePromptAdmissionDeps & {
    restoreConversation: (conversationId: string) => Promise<unknown>;
  } {
    return {
      channel: this.channel,
      store: this.store,
      host: this.host,
      options: this.options,
      isBusy: (conversationId) => this.isBusy(conversationId),
      kickDrain: (conversationId) => this.kickDrain(conversationId),
      audit: this.audit,
      onError: this.options.onError,
      restoreConversation: (conversationId) =>
        this.host.restoreConversation(conversationId, { activate: false }),
    };
  }
  private readonly audit?: RemoteAuditLog | undefined;
  private readonly voice?: VoiceBridgeBundle | undefined;
  private readonly contactService?: TelegramContactService | undefined;

  constructor(
    private readonly channel: RemoteChannel,
    private readonly store: RemoteRequestStore,
    private readonly auth: RemoteAuth,
    private readonly host: ForgeHostFacade,
    private options: RemoteControllerOptions,
    services: RemoteControllerServices = {},
  ) {
    this.audit = services.audit;
    this.voice = services.voice;
    this.contactService = services.contactService;
    this.rateLimiter = new RemoteRateLimiter(options.rateLimitPerMinute);
    this.commandCleanup = new CommandCleanupScheduler({
      channel,
      signal: this.abort.signal,
      delaySeconds: () => this.options.deleteCommandMessagesAfter ?? 0,
      replyDelaySeconds: () => this.options.deleteCommandRepliesAfter ?? 0,
      onError: this.options.onError,
    });
    this.sendTransientMessage = (chatId, text) =>
      sendRemoteEphemeralMessage(channel, this.commandCleanup, chatId, text, this.abort.signal);
    this.outbox = createRemoteOutboxDelivery({
      channel,
      store,
      auth,
      signal: this.abort.signal,
      options,
      speech: services.speech,
      commandCleanup: this.commandCleanup,
    });
    // Both bridges share the same chat round-trip dependencies.
    const bridgeDeps: RemoteBridgeDeps = {
      channel,
      store,
      auth,
      host,
      signal: this.abort.signal,
      maxMessageChars: options.maxMessageChars,
      onError: options.onError,
      cleanup: this.commandCleanup,
    };
    this.approvals = new RemoteApprovalBridge(bridgeDeps);
    this.questions = new RemoteQuestionBridge(bridgeDeps);
    this.progress = new RemoteAgentProgress(
      {
        channel,
        signal: this.abort.signal,
        canDeliver: (chatId) => this.auth.canDeliver(this.channel.name, chatId),
        maxMessageChars: Math.min(options.maxMessageChars, 3_900),
        editIntervalMs: 1_000,
        onError: options.onError,
        armAfter: (chatId, messageIds, delaySeconds) =>
          this.commandCleanup.armAfter(chatId, messageIds, delaySeconds),
        clockIntervalMs: CLOCK_INTERVAL_MS,
        contextBudget: (id) => this.host.contextBudget(id),
      },
      (chatId, conversationId) =>
        this.store.binding(this.channel.name, chatId)?.conversationId === conversationId,
    );
    this.bindingFollower = new RemoteBindingFollower({
      store,
      channelName: channel.name,
      workspaceId: options.workspaceId,
      conversationTitle: (conversationId) =>
        this.host.status().conversations.find((candidate) => candidate.id === conversationId)
          ?.title,
      kick: () => this.outbox.kick(),
      signal: this.abort.signal,
      onError: options.onError,
    });
    this.fanout = new RemoteNotificationFanout({
      store,
      channelName: channel.name,
      workspaceId: options.workspaceId,
      kick: () => this.outbox.kick(),
      ownsProgress: (conversationId) => this.progress.owns(conversationId),
      progress: this.progress,
      outbox: this.outbox,
    });
    this.hostProgress = new HostProgressOpener({
      channel,
      signal: this.abort.signal,
      progress: this.progress,
      target: (conversationId) => this.fanout.mirrorTarget(conversationId),
      canDeliver: (chatId) => this.auth.canDeliver(this.channel.name, chatId),
      enqueuePrompt: (chatId, text, conversationId) =>
        this.enqueuePromptOutbox(chatId, text, conversationId),
      ...(options.onError ? { onError: options.onError } : {}),
    });
  }

  async start(): Promise<void> {
    await this.store.load();
    startRemoteSessionRecovery(
      this.store,
      this.channel.name,
      this.outbox,
      this.abort.signal,
      this.options.onError,
    );
    this.accepting = true;
    this.subscription = this.channel.onEvent((event) => this.handle(event));
    this.approvals.start(this.progress);
    this.questions.start(this.progress);
    await this.channel.start(this.abort.signal);
    this.progressSubscription = this.host.onAgentProgress?.((event) =>
      this.hostProgress.handle(event),
    );
    for (const request of this.store.queued(undefined, this.channel.name)) {
      this.kickDrain(request.conversationId);
    }
    this.outbox.start();
  }
  updateOptions(options: RemoteControllerOptions): void {
    this.options = options;
    this.rateLimiter = new RemoteRateLimiter(options.rateLimitPerMinute);
    this.outbox.updateMaxMessageChars(options.maxMessageChars);
    this.approvals.updateMaxMessageChars(options.maxMessageChars);
    this.questions.updateMaxMessageChars(options.maxMessageChars);
    this.progress.updateMaxMessageChars(Math.min(options.maxMessageChars, 3_900));
    this.outbox.updateUnlockBacklogMax(options.unlockBacklogMax);
  }
  /** Drops held prompts on unpair so a new owner cannot inherit the old owner's queued work. */
  forgetChannel(channel: RemoteInboundEvent['channel']): void {
    this.pending.clearChannel(channel);
  }
  async stop(reason = 'transport shutdown'): Promise<void> {
    this.accepting = false;
    this.bindingFollower.dispose();
    this.commandCleanup.dispose();
    this.abort.abort();
    this.agentAsk.dispose();
    this.subscription?.dispose();
    this.subscription = undefined;
    this.progressSubscription?.dispose();
    this.progressSubscription = undefined;
    this.approvals.stop();
    this.questions.stop();
    this.contactService?.dispose();
    await Promise.allSettled(
      [...this.activeConversations].map((conversationId) =>
        this.host.cancel(conversationId, reason),
      ),
    );
    await Promise.allSettled([...this.drains.values()]);
    this.hostProgress.dispose();
    await this.progress.dispose();
    await this.outbox.stop();
  }
  /** Host notifications use RemoteNotificationFanout so notify_user gets recipient counts. */
  enqueueHostNotification(...args: HostNotificationArgs): Promise<number> {
    return this.fanout.toConversation(...args);
  }
  deliverHostImage(conversationId: string, filePath: string, caption: string): number {
    return this.progress.deliverImage(conversationId, filePath, caption);
  }
  reachForConversation(conversationId: string): number {
    return this.fanout.countOn(conversationId);
  }
  async broadcastHostNotification(text: string, ephemeral?: boolean): Promise<number> {
    return this.fanout.toWorkspace(text, ephemeral);
  }
  followActiveConversation(conversationId: string): Promise<void> {
    return this.bindingFollower.follow(conversationId);
  }
  mirrorTurn: RemoteNotificationFanout['mirrorTurn'] = (...args) => this.fanout.mirrorTurn(...args);
  mirrorPrompt(conversationId: string, text: string): Promise<number> {
    const chatId = this.fanout.mirrorTarget(conversationId);
    if (!chatId) return Promise.resolve(0);
    if (
      !this.progress.mirrorPrompt(conversationId, text, (target, prompt) =>
        this.enqueuePromptOutbox(target, prompt, conversationId),
      )
    ) {
      this.hostProgress.stashPrompt(conversationId, chatId, text);
    }
    return Promise.resolve(1);
  }
  async reportTurnFailure(conversationId: string, text: string): Promise<number> {
    return this.fanout.failureNotice(conversationId, text);
  }
  setMirror(chatId: string, on: boolean): void {
    this.fanout.setMirror(chatId, on);
  }
  isMirrorOn(chatId: string): boolean {
    return this.fanout.isMirrorOn(chatId);
  }
  setNotify(chatId: string, on: boolean): void {
    this.fanout.setNotify(chatId, on);
  }
  isNotifyOn(chatId: string): boolean {
    return this.fanout.isNotifyOn(chatId);
  }
  retireQueuedReceipt(requestId: string): Promise<void> {
    return this.channel.retireQueuedReceipt?.(requestId) ?? Promise.resolve();
  }
  async handle(raw: RemoteInboundEvent): Promise<RemoteInboundDisposition> {
    if (!this.accepting) return { kind: 'retry', reason: 'remote runtime is stopping' };
    const parsed = RemoteInboundEventSchema.safeParse(raw);
    if (!parsed.success) return ephemeralRejection('invalid remote event');
    const event = parsed.data;
    await this.audit?.record(event, 'inbound').catch((error: unknown) => {
      logLostAuditRecord('inbound', error);
    });
    if (event.chatType !== 'private') {
      // A group event has no auth gate behind it, so the limiter is the only
      // thing between a flood and the contact workflow.
      if (!this.rateLimiter.allow(this.rateLimitKey(event))) {
        return ephemeralRejection('remote rate limit exceeded');
      }
      const groupResult = await this.contactService?.handleGroup(event);
      return groupResult ?? ephemeralRejection('private chats only');
    }
    const authGate = await applyRemoteAuthGate(event, {
      auth: this.auth,
      ...(this.contactService ? { contactService: this.contactService } : {}),
      ...(this.audit ? { audit: this.audit } : {}),
      sendTransientMessage: this.sendTransientMessage,
      pending: this.pending,
      outbox: this.outbox,
      store: this.store,
      kickDrain: (conversationId) => this.kickDrain(conversationId),
      approvals: this.approvals,
      questions: this.questions,
      inactivityTimeoutMinutes: () => this.options.inactivityTimeoutMinutes,
      rehandle: (heldEvent) => this.handle(heldEvent),
      scheduleCommandCleanup: (commandEvent) => this.commandCleanup.schedule(commandEvent),
    });
    if (!('continue' in authGate)) return authGate;
    if (!this.rateLimiter.allow(this.rateLimitKey(event))) {
      return ephemeralRejection('remote rate limit exceeded');
    }
    return dispatchAuthorizedRemoteEvent(event, authGate.nonce, {
      channel: this.channel,
      store: this.store,
      auth: this.auth,
      host: this.host,
      options: this.options,
      signal: this.abort.signal,
      approvals: this.approvals,
      questions: this.questions,
      progress: this.progress,
      agentAsk: this.agentAsk,
      ...(this.audit ? { audit: this.audit } : {}),
      ...(this.voice ? { voice: this.voice } : {}),
      ...(this.contactService ? { contactService: this.contactService } : {}),
      isBusy: (conversationId) => this.isBusy(conversationId),
      kickDrain: (conversationId) => this.kickDrain(conversationId),
      commandContext: (textEvent) => this.commandContext(textEvent),
      routeText: (textEvent, overrides) => this.routeText(textEvent, overrides),
    });
  }
  /** One sender in one chat: the key every rate-limit decision is made on. */
  private rateLimitKey(event: RemoteInboundEvent): string {
    return `${event.channel}:${event.senderId}:${event.chatId}`;
  }
  private routeText(
    event: Extract<RemoteInboundEvent, { kind: 'text' }>,
    overrides?: Pick<
      import('./RemoteCommandHandler').RemoteCommandContext,
      'telegramEditMessageId' | 'telegramJobTarget'
    >,
  ): Promise<RemoteInboundDisposition> {
    return routeRemoteText(event, {
      maxMessageChars: this.options.maxMessageChars,
      promptDeps: this.promptDeps,
      acknowledge: this.sendTransientMessage,
      onError: this.options.onError,
      answerQuestion: (chatId, text) => this.questions.answerText(chatId, text),
      voice: this.voice,
      say: (chatId, text) =>
        this.channel.send(chatId, text, { signal: this.abort.signal }).then(() => undefined),
      rerun: (next) => this.handle(next),
      touch: (touched) => this.auth.touch(touched),
      commandContext: (command) => ({ ...this.commandContext(command), ...overrides }),
      scheduleCommandCleanup: (command) => this.commandCleanup.schedule(command),
    });
  }
  private commandContext(event: Extract<RemoteInboundEvent, { kind: 'text' }>) {
    return buildRemoteCommandDeps(
      {
        channel: this.channel,
        store: this.store,
        host: this.host,
        signal: this.abort.signal,
        commandCleanup: this.commandCleanup,
        options: () => this.options,
        totpEnrolled: () => this.auth.totpEnrolled(this.channel.name),
        ...(this.contactService
          ? { contactCommands: this.contactService.handleOwnerCommand.bind(this.contactService) }
          : {}),
      },
      event,
      {
        isNotifyOn: (chatId) => this.isNotifyOn(chatId),
        setNotify: (chatId, on) => this.setNotify(chatId, on),
        isMirrorOn: (chatId) => this.isMirrorOn(chatId),
        setMirror: (chatId, on) => this.setMirror(chatId, on),
        promptDeps: () => this.promptDeps,
      },
    );
  }
  private async enqueuePromptOutbox(
    chatId: string,
    text: string,
    conversationId?: string,
  ): Promise<void> {
    await this.store.notifyOutbox(
      this.channel.name,
      chatId,
      text,
      conversationId !== undefined ? { conversationId } : undefined,
    );
    this.outbox.kick();
  }
  private isBusy(conversationId: string): boolean {
    const status = this.host.status();
    return (
      status.requestChains.some((chain) => chain.conversationId === conversationId) ||
      status.streamingConversationIds.includes(conversationId)
    );
  }

  private kickDrain(conversationId: string): void {
    if (this.drains.has(conversationId)) return;
    const drain = drainRemoteQueue(conversationId, {
      signal: this.abort.signal,
      channel: this.channel,
      store: this.store,
      auth: this.auth,
      host: this.host,
      progress: this.progress,
      outbox: this.outbox,
      activeConversations: this.activeConversations,
      workspaceName: this.options.currentWorkspaceName,
      attachmentStore: () => this.options.attachmentStore,
      isBusy: (id) => this.isBusy(id),
      ...(this.options.onError ? { onError: this.options.onError } : {}),
    })
      .catch((err) =>
        this.options.onError?.(
          `Forge remote queue stopped: ${err instanceof Error ? err.message : String(err)}`,
        ),
      )
      .finally(() => this.drains.delete(conversationId));
    this.drains.set(conversationId, drain);
  }
}
