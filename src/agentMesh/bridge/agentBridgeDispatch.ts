import type { AgentBridgeConfig } from '../../config/agentBridgeSchema';
import { createAdmissionReceiptWaiter, type AdmissionReceiptWaiter } from './agentAdmissionReceipt';
import { AgentBridgeStore, type BridgeRecord, type BridgeSource } from './agentBridgeStore';
import type { BridgeRuntime } from './agentBridgeRuntime';
import {
  BRIDGE_DAY_MS,
  BridgeAcceptedSchema,
  BridgeError,
  BridgeSendSchema,
  verifyBridgeThread,
  type BridgePairing,
  type BridgeSend,
} from './agentBridgeProtocol';

export interface BridgeDispatchOptions {
  config(): AgentBridgeConfig;
  pairing(): BridgePairing | undefined;
  store: AgentBridgeStore;
  runtime: BridgeRuntime;
  /** Includes listener ownership and current pairing/policy generation. */
  assertActive(): void;
  reportError(error: unknown): void;
  now?: () => number;
  admissionWaitMs?: number;
  maxMessageChars?: () => number;
}
interface ActiveTask {
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
}

/** Admission is bounded; execution is not tied to the HTTP connection lifetime. */
export class AgentBridgeDispatch {
  private readonly tasks = new Map<string, ActiveTask>();
  private readonly waiters = new Map<string, AdmissionReceiptWaiter>();
  private disposed = false;
  constructor(private readonly deps: BridgeDispatchOptions) {}

  private active(): {
    config: AgentBridgeConfig & {
      machine: NonNullable<AgentBridgeConfig['machine']>;
      workspace: NonNullable<AgentBridgeConfig['workspace']>;
    };
    pair: BridgePairing;
  } {
    if (this.disposed) throw new BridgeError(503, 'unavailable', 'Bridge has stopped.');
    this.deps.assertActive();
    const config = this.deps.config();
    const pair = this.deps.pairing();
    if (!config.enabled || !config.machine || !config.workspace || !pair)
      throw new BridgeError(403, 'not_accepted', 'Agent bridge is disabled or unpaired.');
    return {
      config: { ...config, machine: config.machine, workspace: config.workspace },
      pair,
    };
  }
  private requireRecord(id: string): BridgeRecord {
    const record = this.deps.store.get(id);
    if (!record) throw new BridgeError(500, 'storage_error', 'Bridge record is missing.', true);
    return record;
  }
  async receive(
    input: unknown,
    disconnected?: AbortSignal,
    localSource?: BridgeSource,
  ): Promise<ReturnType<typeof BridgeAcceptedSchema.parse>> {
    const request = BridgeSendSchema.parse(input);
    const { config, pair } = this.active();
    if (request.workspace_id !== config.workspace.id)
      throw new BridgeError(403, 'not_accepted', 'Bridge workspace is not configured here.');
    const previous = this.deps.store.duplicate(request);
    if (previous) return this.acceptance(previous, request);
    verifyBridgeThread(
      pair,
      request,
      config.machine,
      config.max_hops,
      this.deps.now?.() ?? Date.now(),
    );
    if (request.text.length > Math.min(16_000, this.deps.maxMessageChars?.() ?? 16_000))
      throw new BridgeError(413, 'not_accepted', 'Bridge prompt exceeds the inbound limit.');
    await this.deps.runtime.preflight(request);
    this.active();
    if (disconnected?.aborted)
      throw new BridgeError(409, 'not_accepted', 'Sender disconnected before bridge acceptance.');
    // No await between duplicate check, accepted persistence and task ownership.
    const raced = this.deps.store.duplicate(request);
    if (raced) return this.acceptance(raced, request);
    if (
      localSource &&
      (localSource.kind !== 'chat' || localSource.workspace_id !== config.workspace.id)
    )
      throw new BridgeError(
        403,
        'not_accepted',
        'Local bridge task source differs from this workspace.',
      );
    const record = this.deps.store.accept(request, localSource);
    const waiter = createAdmissionReceiptWaiter();
    this.waiters.set(record.id, waiter);
    const close = (): void => waiter.close();
    disconnected?.addEventListener('abort', close, { once: true });
    if (disconnected?.aborted) close();
    this.start(record);
    try {
      await waiter.waitFor(this.deps.admissionWaitMs ?? 8_000);
      // Read persisted evidence, never a provisional callback that failed to write.
      return this.acceptance(this.requireRecord(record.id), request);
    } finally {
      disconnected?.removeEventListener('abort', close);
      waiter.close();
      if (this.waiters.get(record.id) === waiter) this.waiters.delete(record.id);
    }
  }
  private acceptance(
    record: BridgeRecord,
    request: BridgeSend,
  ): ReturnType<typeof BridgeAcceptedSchema.parse> {
    const { config, pair } = this.active();
    return BridgeAcceptedSchema.parse({
      v: 1,
      pair_id: pair.pair_id,
      machine: config.machine,
      workspace_id: config.workspace.id,
      request_id: record.id,
      exchange_id: record.id,
      admission: record.admission,
      thread: request.thread,
      ...(record.conversation_id ? { conversation_id: record.conversation_id } : {}),
    });
  }
  private start(record: BridgeRecord): void {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error('Bridge execution expired after 24 hours.')),
      BRIDGE_DAY_MS,
    );
    timer.unref?.();
    this.tasks.set(record.id, { controller, timer });
    void this.run(record, controller)
      .catch((error) => this.deps.reportError(error))
      .finally(() => {
        clearTimeout(timer);
        this.tasks.delete(record.id);
      });
  }
  private async run(record: BridgeRecord, controller: AbortController): Promise<void> {
    try {
      this.active();
      this.deps.store.dispatch(record.id);
      const result = await this.deps.runtime.execute(record, {
        signal: controller.signal,
        admission: (value) => {
          this.active();
          const next = this.deps.store.admit(record.id, value);
          this.waiters.get(record.id)?.settle(next.admission);
        },
        bind: (binding) => {
          this.active();
          this.deps.store.bind(record.id, binding);
        },
      });
      this.active();
      let current = this.requireRecord(record.id);
      if (
        result.uncertain ||
        (result.outcome === 'completed' && current.admission.kind === 'pending')
      ) {
        this.deps.store.unknown(
          record.id,
          result.uncertain
            ? result.text
            : 'The runtime returned without confirmed startup custody. Do not resend automatically.',
        );
        this.waiters.get(record.id)?.settle({ kind: 'pending' });
        return;
      }
      if (current.admission.kind === 'pending') {
        current = this.deps.store.admit(record.id, {
          kind: 'refused',
          error: controller.signal.aborted
            ? 'Bridge task cancelled before startup.'
            : result.outcome === 'failed'
              ? result.text.slice(0, 1000) || 'Bridge startup failed.'
              : 'No runtime startup evidence was reported.',
        });
      }
      this.deps.store.finish(
        record.id,
        controller.signal.aborted ? 'cancelled' : result.outcome,
        result.text,
      );
      this.waiters.get(record.id)?.settle(current.admission);
    } catch (error) {
      if (this.disposed) return;
      this.active();
      const reason = error instanceof Error ? error.message.slice(0, 1000) : 'Bridge task failed.';
      const current = this.requireRecord(record.id);
      if (current.admission.kind === 'pending')
        this.deps.store.admit(record.id, {
          kind: 'refused',
          error: reason || 'Bridge startup failed.',
        });
      this.deps.store.finish(record.id, controller.signal.aborted ? 'cancelled' : 'failed', reason);
      this.waiters.get(record.id)?.settle(this.requireRecord(record.id).admission);
    }
  }
  dispose(): void {
    if (this.disposed) return;
    // Close waiting responses before generation invalidation; accepted work is
    // cancelled because its OWNER is stopping, never because a sender disconnected.
    for (const waiter of this.waiters.values()) waiter.close();
    this.waiters.clear();
    this.disposed = true;
    for (const [id, task] of this.tasks) {
      clearTimeout(task.timer);
      task.controller.abort();
      try {
        this.deps.store.unknown(
          id,
          'Bridge owner stopped after dispatch may have begun. Do not resend automatically.',
        );
      } catch (error) {
        this.deps.reportError(error);
      }
    }
    this.tasks.clear();
  }
}
