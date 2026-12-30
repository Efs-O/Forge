import * as path from 'path';
import { randomUUID } from 'crypto';
import type { ForgeConfig } from '../config/types';
import type { CompactionEvent } from '../sidebar/compaction/CompactionService';
import { errorMessage } from '../util/describeError';
import { RemoteAuth } from './RemoteAuth';
import { RemoteController } from './RemoteController';
import { buildVoiceBridge, type VoiceBridgeBundle } from './RemoteVoiceBridge';
import { SharedWhisperRunnerService } from '../voice/SharedWhisperRunner';
import { buildSpeechDelivery, type RemoteSpeechDelivery } from './RemoteSpeechDelivery';
import { RemoteRequestStore } from './RemoteRequestStore';
import { RemoteContactStore } from './RemoteContactStore';
import { ContactInstructionsLoader } from './ContactInstructionsLoader';
import { TelegramContactService } from './TelegramContactService';
import { RemoteLeaseError, RemoteTransportLease } from './RemoteTransportLease';
import { clearOwnReloadReservation, reservedForAnotherWorkspace } from './remoteReloadReservation';
import type { RemoteChannel, RemoteChannelName, RemoteRuntimeOptions } from './types';
import { RemoteAuditLog } from './RemoteAuditLog';
import { subscribeHostToRemote, type HostSubscriptions } from './remoteHostSubscriptions';
import { JobOutboxWatcher } from './JobOutboxWatcher';
import { deliverOwnerNotification } from './ownerNotification';
import { defaultOutboxDir } from '../jobs/JobOutbox';
import { getLogger } from '../util/logger';
import {
  buildRemoteControllerOptions,
  type RemoteControllerOptionsDeps,
} from './remoteControllerOptions';

export interface ActiveTransport {
  channel: RemoteChannel;
  controller: RemoteController;
  lease: RemoteTransportLease;
  subscriptions: HostSubscriptions;
  voice?: VoiceBridgeBundle | undefined;
  speech?: RemoteSpeechDelivery | undefined;
  contactService?: TelegramContactService | undefined;
  /**
   * Drains the jobs outbox to the owner chat (B.4). Present only when
   * `jobs.enabled`: this window holds the Telegram lease, so it is the one
   * whose sink can reach the owner's phone, and it is the one that delivers
   * what the scheduler window wrote.
   */
  jobOutboxWatcher?: JobOutboxWatcher | undefined;
  /** Aborted on stop, so voice work in flight does not outlive the transport. */
  abort: AbortController;
}

/**
 * How long a target keeps trying for the lease after a handoff. The 90 s bound
 * covers the measured 73 s worst-case activation delay and must exceed the 20 s
 * stale horizon; an earlier timeout could strand a slow target. (see 249415a4)
 */
export const TAKEOVER_CLAIM_DEADLINE_MS = 90_000;

/**
 * How long an ordinary start waits for the lease when no chat is waiting for
 * this window: one retry, because the holder is serving the phone right now and
 * a longer wait would only stall this window's own lifecycle chain — activation
 * awaits `applyConfig`, so a window with nothing to claim must fail fast, the
 * way it always did, and be retried by `RemoteWindowWatch` if the lease comes
 * free later.
 */
export const TAKEOVER_RACE_DEADLINE_MS = 2_000;

const TAKEOVER_RETRY_MS = 2_000;

/** The last lease refusal, handed on unchanged. A second window has always
 *  seen this text in its start failure, and phase 2 must not give it a new
 *  wording along with the new behaviour: what changed is that `takeOver` now
 *  **throws** it instead of returning quietly after five attempts.
 */
function lastTakeoverFailure(last: unknown): RemoteLeaseError {
  if (last instanceof RemoteLeaseError) return last;
  return new RemoteLeaseError(
    `Forge could not take over the transports: ${last instanceof Error ? last.message : String(last ?? 'no attempt was made')}`,
  );
}

/** One shutdown step that rejected, named so the report can say which one. */
type ShutdownFailure = { step: string; error: unknown };

/**
 * Report how a transport's shutdown went. One failed step is rethrown unchanged,
 * so its caller keeps the error it has always seen; several are named together
 * in one message, because a nested finally surfaces only the last rejection and
 * the steps behind it are what a reader is missing.
 */
function reportShutdownFailures(name: RemoteChannelName, failed: readonly ShutdownFailure[]): void {
  if (failed.length === 0) return;
  if (failed.length === 1) throw failed[0].error;
  const detail = failed.map((item) => `${item.step}: ${errorMessage(item.error)}`).join('; ');
  throw new Error(
    `Forge remote ${name} shutdown failed in ${String(failed.length)} steps: ${detail}`,
    { cause: failed[0].error },
  );
}

/** Everything a transport manager is built from: the runtime's options, the
 *  durable stores it writes through, and the callbacks it reports up through. */
export interface RemoteTransportManagerDeps {
  options: RemoteRuntimeOptions;
  store: RemoteRequestStore;
  auth: RemoteAuth;
  audit: RemoteAuditLog;
  controllerOptionsDeps: RemoteControllerOptionsDeps;
  onCompaction: (event: CompactionEvent, controller: RemoteController) => void;
  onBeforeConversationNotify: (
    controller: RemoteController,
    conversationId: string,
  ) => Promise<void>;
  onTransportStopped: (controller: RemoteController) => void;
  notifyStatus: () => void;
}

/**
 * Owns the lifecycle of running transports: lease acquisition, channel
 * construction, voice/speech wiring, controller startup and teardown. The
 * runtime keeps the reads (pairing, status, validation), the lifecycle
 * *serialization* (the lifecycleTail promise chain), and the config-write +
 * handoff machinery; this class owns the active map and the start/stop
 * mechanics. The controller-options deps bundle is built once by the runtime
 * and handed in here, so its callbacks close over live runtime state rather
 * than a config snapshot.
 */
export class RemoteTransportManager {
  private readonly active = new Map<RemoteChannelName, ActiveTransport>();
  /** Used only by RemoteTransportLease.acquire; kept here so the runtime need not thread it. */
  private readonly instanceId = randomUUID();

  /** The runtime's reads and callbacks, plus the four stores this class writes
   *  through. One object because the last five entries were four callbacks and a
   *  status poke in a row — a caller could swap two of them and still compile. */
  private readonly options: RemoteRuntimeOptions;
  private readonly store: RemoteRequestStore;
  private readonly auth: RemoteAuth;
  private readonly audit: RemoteAuditLog;
  private readonly controllerOptionsDeps: RemoteControllerOptionsDeps;
  private readonly onCompaction: (event: CompactionEvent, controller: RemoteController) => void;
  private readonly onBeforeConversationNotify: (
    controller: RemoteController,
    conversationId: string,
  ) => Promise<void>;
  private readonly onTransportStopped: (controller: RemoteController) => void;
  private readonly notifyStatus: () => void;

  constructor(deps: RemoteTransportManagerDeps) {
    this.options = deps.options;
    this.store = deps.store;
    this.auth = deps.auth;
    this.audit = deps.audit;
    this.controllerOptionsDeps = deps.controllerOptionsDeps;
    this.onCompaction = deps.onCompaction;
    this.onBeforeConversationNotify = deps.onBeforeConversationNotify;
    this.onTransportStopped = deps.onTransportStopped;
    this.notifyStatus = deps.notifyStatus;
  }

  get(name: RemoteChannelName): ActiveTransport | undefined {
    return this.active.get(name);
  }

  /** Sorted, so two reads of an unchanged set compare equal. */
  names(): RemoteChannelName[] {
    return [...this.active.keys()].sort();
  }

  values(): IterableIterator<ActiveTransport> {
    return this.active.values();
  }

  has(name: RemoteChannelName): boolean {
    return this.active.has(name);
  }

  private async acquireTransportLease(channelName: 'telegram'): Promise<RemoteTransportLease> {
    const leaseDirectory = path.join(this.options.storageDirectory, 'remote-leases');
    const reservation = await reservedForAnotherWorkspace(
      leaseDirectory,
      channelName,
      this.options.workspaceId,
    );
    if (reservation) {
      throw new RemoteLeaseError(
        `Forge lease "${channelName}" is held for a window that is reloading (until ${new Date(reservation.expiresAt).toISOString()}).`,
      );
    }
    await this.store.reconcileDeadClaims();
    const lease = await RemoteTransportLease.acquire({
      directory: leaseDirectory,
      key: channelName,
      workspaceId: this.options.workspaceId,
      instanceId: this.instanceId,
      onLost: (message) => {
        this.options.notifyLocal(message);
        void this.stopTransport(channelName).catch((err) =>
          this.options.notifyLocal(
            `Forge remote ${channelName} shutdown failed: ${errorMessage(err)}`,
          ),
        );
      },
    });
    // The lease is ours now, so an item still marked `sending` belongs to a
    // window that died mid-send: start-up reconciliation is the only other place
    // those are reset, and a window taking over a live lease never runs it. This
    // must not happen before the acquire — another live window may be sending
    // this channel's items right now. Scoped to the lease's channel.
    const requeued = await this.store.requeueSendingOutbox(channelName);
    if (requeued > 0)
      getLogger().warn(
        `[remote] re-queued ${String(requeued)} ${channelName} outbox item(s) a window left in "sending"`,
      );
    await clearOwnReloadReservation(leaseDirectory, channelName, this.options.workspaceId).catch(
      (err: unknown) => {
        getLogger().warn(
          `[remote] could not clear the Telegram reload reservation: ${String(err)}`,
        );
      },
    );
    this.store.setClaimOwner(channelName, lease.claimIdentity());
    return lease;
  }

  private createContactService(
    channelName: 'telegram',
    channel: RemoteChannel,
    config: ForgeConfig,
  ): TelegramContactService | undefined {
    if (channelName !== 'telegram' || config.remote?.contacts.enabled !== true) return undefined;
    return new TelegramContactService({
      channel,
      auth: this.auth,
      store: new RemoteContactStore(this.store),
      host: this.options.host,
      instructions: new ContactInstructionsLoader(this.controllerOptionsDeps.workspaceRoot),
      audit: this.audit,
      onError: this.options.notifyLocal,
      runtime: { webEnabled: config.remote.contacts.web.enabled },
    });
  }

  async startTransport(channelName: 'telegram', config: ForgeConfig): Promise<void> {
    if (config.remote?.enabled !== true || config.remote[channelName].enabled !== true) return;
    const factory = this.options.channelFactories?.[channelName];
    if (!factory) {
      this.options.notifyLocal(
        `Forge remote ${channelName} is enabled but its transport is unavailable.`,
      );
      return;
    }
    const lease = await this.acquireTransportLease(channelName);
    let voice: VoiceBridgeBundle | undefined;
    const abort = new AbortController();
    try {
      const channel = await factory({
        getCursor: (key) => this.store.cursor(key),
        setCursor: (key, value) => this.store.setCursor(key, value),
        linkPreviews: config.remote.telegram.link_previews,
        // The owner id and its change hook come from the auth store: Telegram's
        // command menus are scoped to the paired owner, and pairing can be gained
        // or lost while this transport is already running. (C1)
        getOwnerId: () => this.auth.getOwner('telegram'),
        onOwnerChanged: (listener) => this.auth.onOwnerChange(listener),
      });
      voice = buildVoiceBridge(channel, config, undefined, {
        confirmServerStart: this.options.confirmWhisperServerStart,
        signal: abort.signal,
        shared: this.options.sharedWhisperRunner ?? new SharedWhisperRunnerService(),
      });
      const speech = buildSpeechDelivery(channel, config, abort.signal, this.options.notifyLocal);
      const contactService = this.createContactService(channelName, channel, config);
      const controller = new RemoteController(
        channel,
        this.store,
        this.auth,
        this.options.host,
        buildRemoteControllerOptions(config, this.controllerOptionsDeps),
        { audit: this.audit, voice, speech, contactService },
      );
      // The channel reports queued acknowledgements and transient notices; the
      // controller owns their deletion timers and delay policy.
      channel.setEphemeralMessageHandler?.((chatId, messageIds, kind) =>
        controller.armEphemeralMessage(chatId, messageIds, kind),
      );
      const subscriptions = subscribeHostToRemote(this.options.host, controller, {
        onCompaction: (event) => this.onCompaction(event, controller),
        onActivityError: (message) =>
          this.options.notifyLocal(`Forge remote activity notification failed: ${message}`),
        onBeforeConversationNotify: (ctrl, conversationId) =>
          this.onBeforeConversationNotify(ctrl, conversationId),
      });
      try {
        // Subscribe before channel startup: an automatic compaction can
        // complete while a transport is activating. Controller.start() starts
        // the durable outbox, which flushes anything queued here.
        await controller.start();
        // After start: a request a reload interrupted is answered over this channel.
        contactService
          ?.recoverInterrupted()
          .catch((err: Error) =>
            this.options.notifyLocal(`Forge contact recovery failed: ${err.message}`),
          );
        // The jobs outbox is drained by whoever holds the Telegram lease, not
        // by the scheduler window (whose sink cannot reach the owner's phone).
        // Gated on `jobs.enabled` so a jobs-less config adds no watcher.
        const jobOutboxWatcher =
          channelName === 'telegram' && config.jobs?.enabled === true
            ? new JobOutboxWatcher({
                outboxDir: defaultOutboxDir(),
                deliver: (text) =>
                  deliverOwnerNotification(channel, this.auth, this.store, controller.outbox, text),
                onError: (message) => this.options.notifyLocal(message),
              })
            : undefined;
        jobOutboxWatcher?.start();
        this.active.set(channelName, {
          channel,
          controller,
          lease,
          subscriptions,
          abort,
          ...(voice ? { voice } : {}),
          ...(speech ? { speech } : {}),
          ...(contactService ? { contactService } : {}),
          ...(jobOutboxWatcher ? { jobOutboxWatcher } : {}),
        });
        this.notifyStatus();
      } catch (err) {
        subscriptions.dispose();
        this.onTransportStopped(controller);
        abort.abort();
        // start() arms the recovery timer and the approval/question sinks
        // before the channel starts, so a failed channel leaves them running.
        // stop() also disposes the contact service.
        await controller
          .stop()
          .catch((stopErr: Error) =>
            this.options.notifyLocal(
              `Forge remote ${channelName} cleanup failed: ${stopErr.message}`,
            ),
          );
        await voice?.dispose();
        throw err;
      }
    } catch (err) {
      abort.abort();
      this.store.setClaimOwner(channelName, undefined);
      await lease.release();
      throw err;
    }
  }

  /** Starts every configured transport, or none: a partial start is stopped again. */
  async startAll(config: ForgeConfig): Promise<void> {
    try {
      for (const channelName of ['telegram'] as const) {
        await this.startTransport(channelName, config);
      }
    } catch (err) {
      await this.stopActive();
      throw err;
    }
  }

  /** Retry lease acquisition until the deadline, then throw; disposal aborts retries. */
  async takeOver(
    config: ForgeConfig,
    opts: { deadlineMs?: number; signal?: AbortSignal } = {},
  ): Promise<void> {
    const deadlineMs = opts.deadlineMs ?? TAKEOVER_CLAIM_DEADLINE_MS;
    const startedAt = Date.now();
    let last: unknown;
    for (;;) {
      if (this.active.size > 0) return;
      try {
        await this.startAll(config);
        return;
      } catch (err) {
        if (!(err instanceof RemoteLeaseError)) throw err;
        last = err;
      }
      const remaining = deadlineMs - (Date.now() - startedAt);
      if (remaining <= 0 || opts.signal?.aborted) throw lastTakeoverFailure(last);
      await this.sleep(Math.min(TAKEOVER_RETRY_MS, remaining), opts.signal);
      if (opts.signal?.aborted) throw lastTakeoverFailure(last);
    }
  }

  /** Bounded sleep that ends early on abort, so `dispose()` is not a wait. */
  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      function done(): void {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      }
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  async stopTransport(name: RemoteChannelName, reason?: string): Promise<void> {
    const transport = this.active.get(name);
    if (!transport) return;
    // Load-bearing order (do not reorder): delete before notify so the sidebar
    // chip never reports a transport active while it is tearing down;
    // subscriptions disposed before controller.stop() so host events fired
    // during shutdown are dropped — current behaviour, pinned by tests.
    this.active.delete(name);
    this.notifyStatus();
    transport.subscriptions.dispose();
    // Drop the transport's pending aggregated-compaction state with it: the
    // buffer is a display convenience, and a stopped transport must not fire a
    // stray "N compactions complete." into a chat that no longer has a sink.
    this.onTransportStopped(transport.controller);
    transport.jobOutboxWatcher?.stop();
    transport.abort.abort();
    // Every step below runs even when an earlier one rejects: the lease has to
    // be released and the claim owner cleared, or the next window waits out the
    // stale horizon for a transport that is already gone. Nothing is swallowed —
    // each rejection is kept, and all of them are reported once the four steps
    // have run, in this order.
    const failed: ShutdownFailure[] = [];
    const step = async (what: string, action: () => Promise<unknown>): Promise<void> => {
      try {
        await action();
      } catch (error) {
        failed.push({ step: what, error });
      }
    };
    await step('controller stop', () => transport.controller.stop(reason));
    await step('voice dispose', async () => {
      await transport.voice?.dispose();
    });
    await step('lease release', () => transport.lease.release());
    this.store.setClaimOwner(name, undefined);
    reportShutdownFailures(name, failed);
  }

  async stopActive(reason?: string): Promise<void> {
    await Promise.all([...this.active.keys()].map((name) => this.stopTransport(name, reason)));
  }
}
