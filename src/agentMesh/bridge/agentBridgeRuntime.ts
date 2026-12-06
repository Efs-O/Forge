import { z } from 'zod';
import { BridgeMarkerSchema, type BridgeMarker } from './agentBridgeMarker';
export { type BridgeMarker } from './agentBridgeMarker';
import { agentTargetCatalog, discoverAgentTargets } from '../links/agentTargets';
import {
  makeAskAgentHandler,
  type AskAgentContext,
  type AskAgentServiceOptions,
} from '../links/askAgentService';
import type { FacadeSendOptions } from '../../sidebar/hostFacadeDeps';
import type { ForgeRequestOutcome } from '../../sidebar/turn/turnOutcome';
import type { AgentBridgeConfig } from '../../config/agentBridgeSchema';
import {
  BridgeError,
  BridgeId,
  OutcomeSchema,
  type BridgeAdmission,
  type BridgeSend,
} from './agentBridgeProtocol';
import type { BridgeRecord } from './agentBridgeStore';

export interface BridgeExecution {
  signal: AbortSignal;
  admission(value: BridgeAdmission): void;
  bind(value: { conversation_id?: string; session_id?: string }): void;
}
export interface BridgeResult {
  outcome: z.infer<typeof OutcomeSchema>;
  text: string;
  uncertain?: boolean;
}
export interface BridgeRuntime {
  preflight(request: BridgeSend): Promise<void>;
  execute(record: BridgeRecord, execution: BridgeExecution): Promise<BridgeResult>;
}
/** All hooks are required: omission must never silently lose provenance/approval custody. */
export interface BridgeNativeHooks {
  available(conversationId?: string): boolean;
  create(marker: BridgeMarker): Promise<string>;
  getMarker(conversationId: string): BridgeMarker | undefined;
  persistMarker(conversationId: string, marker: BridgeMarker): Promise<void>;
  send(
    conversationId: string,
    text: string,
    options: FacadeSendOptions & { onClaimed?: () => void },
  ): Promise<ForgeRequestOutcome>;
  cancel(conversationId: string): Promise<void>;
  recordFailure(
    conversationId: string,
    source: string,
    prompt: string,
    reason: string,
  ): Promise<void>;
  reportError(error: unknown): void;
}
export interface BridgeCodexHooks {
  options: AskAgentServiceOptions;
  createContext(
    marker: BridgeMarker,
    signal: AbortSignal,
  ): Promise<{ context: AskAgentContext; dispose(): Promise<void> }>;
  /** Register launch provenance before any child can call a local bridge route. */
  registerLaunch(exchangeId: string, marker: BridgeMarker): () => void;
  /** Must durably bind synchronously before the new session can use bridge routes. */
  bindSession(sessionId: string, marker: BridgeMarker): void;
}
const BRIDGED_OWNER_ACCESS_REFUSAL =
  'Bridged work cannot notify the owner or address owner sessions. Return the result through the bridge verdict.';

/** Host routes and native preflight both call this; hiding tools is insufficient. */
export function refuseBridgeOwnerAccess(
  marker: BridgeMarker | undefined,
  action: string,
  unrelatedTarget = false,
): void {
  if (
    marker &&
    (unrelatedTarget ||
      new Set([
        'notify_user',
        'notify',
        'remote-ask',
        'remote-notify',
        'send-file',
        'telegram',
      ]).has(action))
  )
    throw new BridgeError(403, 'forbidden', BRIDGED_OWNER_ACCESS_REFUSAL);
}
export function markerFor(request: BridgeSend): BridgeMarker {
  return BridgeMarkerSchema.parse({
    pair_id: request.thread.node.pair_id,
    node: request.thread.node,
    workspace_id: request.workspace_id,
    exchange_id: request.request_id,
  });
}

/** Native bus submission and the existing selected-agent service; never a second CLI runner. */
export class AgentBridgeRuntime implements BridgeRuntime {
  constructor(
    private readonly config: () => AgentBridgeConfig,
    private readonly native: BridgeNativeHooks,
    private readonly codex?: BridgeCodexHooks,
  ) {}

  private assertEnabled(target: BridgeSend['target']): AgentBridgeConfig {
    const config = this.config();
    if (!config.enabled || !config.workspace || !config.expose.includes(target))
      throw new BridgeError(403, 'not_accepted', 'Agent bridge target is disabled.');
    if (
      target === 'codex' &&
      (!config.allow_unrestricted_cli || !config.codex_target || !this.codex)
    )
      throw new BridgeError(
        403,
        'not_accepted',
        'Unrestricted Codex tasks require separate receiving policy opt-in.',
      );
    return config;
  }
  async preflight(request: BridgeSend): Promise<void> {
    this.assertEnabled(request.target);
    if (request.target === 'forge') {
      if (!this.native.available(request.conversation_id))
        throw new BridgeError(409, 'not_accepted', 'Native Forge target is unavailable.');
      if (request.conversation_id) {
        const marker = this.native.getMarker(request.conversation_id);
        if (
          !marker ||
          marker.pair_id !== request.thread.node.pair_id ||
          marker.node.thread_id !== request.thread.node.thread_id ||
          marker.workspace_id !== request.workspace_id
        )
          throw new BridgeError(
            403,
            'not_accepted',
            "Follow-up requires this thread's bridge-owned chat.",
          );
      }
    }
  }
  async execute(record: BridgeRecord, execution: BridgeExecution): Promise<BridgeResult> {
    const request = record.request;
    if (!request) throw new Error('Bridge execution lacks its accepted request.');
    execution.signal.throwIfAborted();
    const config = this.assertEnabled(request.target);
    const marker = markerFor(request);
    if (request.target === 'forge') {
      return this.executeNative(record, request, marker, execution);
    }
    return this.executeCodex(record, request, config, marker, execution);
  }
  private async executeNative(
    record: BridgeRecord,
    request: BridgeSend,
    marker: BridgeMarker,
    execution: BridgeExecution,
  ): Promise<BridgeResult> {
    const id = request.conversation_id ?? (await this.native.create(marker));
    BridgeId.parse(id);
    await this.native.persistMarker(id, marker);
    execution.bind({ conversation_id: id });
    execution.signal.throwIfAborted();
    const cancel = (): void => {
      void this.native.cancel(id).catch((error) => this.native.reportError(error));
    };
    execution.signal.addEventListener('abort', cancel, { once: true });
    let admitted = false;
    try {
      const prompt = `[Bridge exchange ${record.id} from ${request.thread.parent.receiver_machine} (${request.from_label})]\n\n${request.text}`;
      const result = await this.native.send(id, prompt, {
        origin: { kind: 'chat' },
        onClaimed: () => {
          execution.signal.throwIfAborted();
          admitted = true;
          execution.admission({ kind: 'claimed' });
        },
        onStarted: () => {
          execution.signal.throwIfAborted();
          admitted = true;
          execution.admission({ kind: 'admitted' });
        },
      });
      if (result.kind === 'failed' && !admitted)
        await this.native.recordFailure(id, request.from_label, request.text, result.error);
      return {
        outcome: result.kind,
        text: result.kind === 'failed' ? result.error : (result.finalText ?? ''),
      };
    } catch (error) {
      if (!admitted)
        await this.native.recordFailure(
          id,
          request.from_label,
          request.text,
          error instanceof Error ? error.message : 'Native bridge startup failed.',
        );
      throw error;
    } finally {
      execution.signal.removeEventListener('abort', cancel);
    }
  }
  private async executeCodex(
    record: BridgeRecord,
    request: BridgeSend,
    config: AgentBridgeConfig,
    marker: BridgeMarker,
    execution: BridgeExecution,
  ): Promise<BridgeResult> {
    const hooks = this.codex;
    const configured = config.codex_target;
    const workspace = config.workspace;
    if (!hooks || !configured || !workspace)
      throw new BridgeError(
        403,
        'not_accepted',
        'Unrestricted Codex tasks require separate receiving policy opt-in.',
      );
    const unregister = hooks.registerLaunch(record.id, marker);
    const created = await hooks.createContext(marker, execution.signal).catch((error) => {
      unregister();
      throw error;
    });
    try {
      execution.bind({ conversation_id: created.context.conversation.id });
      const target = await discoverBridgeCodexTarget(
        hooks,
        workspace.root,
        configured,
        created.context.conversation.id,
        execution.signal,
      );
      let sessionBound = false;
      let accepted = false;
      let launchAttempted = false;
      const options: AskAgentServiceOptions = {
        ...hooks.options,
        runtime: {
          ...hooks.options.runtime,
          runHeadless: async (launch) => {
            launchAttempted = true;
            if (
              launch.agent !== 'codex' ||
              launch.startNew !== true ||
              launch.model !== configured.model ||
              launch.effort !== configured.effort
            )
              throw new Error('Bridge CLI launch is not the exact configured NEW Codex task.');
            return hooks.options.runtime.runHeadless({
              ...launch,
              onSessionId: (id) => {
                hooks.bindSession(id, marker);
                execution.bind({ session_id: id });
                sessionBound = true;
                launch.onSessionId(id);
                if (accepted) execution.admission({ kind: 'admitted' });
              },
              onAccepted: () => {
                execution.signal.throwIfAborted();
                accepted = true;
                launch.onAccepted?.();
                if (sessionBound) execution.admission({ kind: 'admitted' });
              },
            });
          },
        },
      };
      execution.signal.throwIfAborted();
      const result = await makeAskAgentHandler(options)(
        {
          agent: 'codex',
          targetId: target.targetId,
          message: request.text,
          subject: 'Paired machine task',
        },
        created.context,
      );
      if (result.mayStillBeWorking || (launchAttempted && !sessionBound))
        return {
          outcome: 'failed',
          text: 'Codex dispatch may have begun without confirmed final custody. Do not resend automatically.',
          uncertain: true,
        };
      return {
        outcome:
          result.status === 'completed'
            ? 'completed'
            : result.status === 'cancelled'
              ? 'cancelled'
              : 'failed',
        text: result.error ?? result.finalText,
      };
    } finally {
      unregister();
      await created.dispose();
    }
  }
}

async function discoverBridgeCodexTarget(
  hooks: BridgeCodexHooks,
  workspaceRoot: string,
  configured: NonNullable<AgentBridgeConfig['codex_target']>,
  conversationId: string,
  signal: AbortSignal,
) {
  const found = await discoverAgentTargets(
    hooks.options.getConfig(),
    workspaceRoot,
    signal,
    'new_task',
  );
  const exact = found.targets.find(
    (t) =>
      t.agent === 'codex' &&
      t.kind === 'new_task' &&
      t.model === configured.model &&
      t.effort === configured.effort,
  );
  if (!exact)
    throw new Error('Configured bridge Codex model/effort is unavailable; no task was started.');
  const [target] = agentTargetCatalog.publish(conversationId, workspaceRoot, [exact]);
  return target;
}
