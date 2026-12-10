import { AgentInbox, type InboxMessageOptions } from '../bus/agentInbox';
import type { AdmissionSettle } from './agentAdmissionReceipt';
import type { MidTurnTellDrain } from '../../agent/MidTurnTellDrain';
import type {
  HostActivity,
  HostConversations,
  HostContext,
  HostSending,
} from '../../sidebar/hostFacadeRoles';
import type { FacadeSendOptions } from '../../sidebar/hostFacadeDeps';
import type { ForgeRequestOutcome } from '../../sidebar/turn/turnOutcome';
import { subscribeConversationSettled } from '../../chat/workerChatWake';
import { submitBusMessage } from '../../vscode/agentBusSubmission';
import { activeChatIds } from '../../tools/chatMessageResolver';

interface BridgeMeta {
  finishBridge?(outcome: ForgeRequestOutcome): void;
  internalBridgeReply?: boolean;
}
interface Pending {
  conversationId: string;
  inboxId?: string;
  admitted: boolean;
  finish(outcome: ForgeRequestOutcome): void;
}
/** A source in the existing mid-turn drain, using the real inbox claim/start hooks. */
export class AgentBridgeNativeInbox {
  private readonly inbox: AgentInbox;
  private readonly pending = new Set<Pending>();
  private readonly claimed = new Map<string, BridgeMeta[]>();
  private readonly bridgeMeta = new WeakMap<AdmissionSettle, BridgeMeta>();
  private readonly subscription: { dispose(): void };
  private disposed = false;
  constructor(
    private readonly facade: HostConversations & HostSending & HostContext & HostActivity,
    drain: MidTurnTellDrain,
    private readonly reportError: (error: unknown) => void,
    private readonly sendReply: (
      conversationId: string,
      text: string,
      onStarted: () => void,
    ) => Promise<ForgeRequestOutcome>,
  ) {
    const target = (options?: InboxMessageOptions): string => {
      if (!options?.targetConversationId)
        throw new Error('Bridge prompt has no addressed conversation.');
      return options.targetConversationId;
    };
    this.inbox = new AgentInbox({
      // The same "mid-turn" `chatRefs` reports and `SendPipeline` refuses: a
      // chain can outlive the streaming turn, and submitting into one would
      // fail the prompt here, where queueing delivers it a moment later.
      isBusy: (options) => activeChatIds(facade.status()).has(target(options)),
      laneOf: target,
      warn: (message) => reportError(new Error(message)),
      submit: async (prompt, options) => {
        const bridge = options?.onAdmission ? this.bridgeMeta.get(options.onAdmission) : undefined;
        const end = bridge?.internalBridgeReply
          ? await this.sendReply(target(options), prompt, () =>
              options?.onAdmission?.({ kind: 'admitted' }),
            )
          : await submitBusMessage(facade, prompt, options);
        const outcome: ForgeRequestOutcome =
          end.kind === 'failed'
            ? {
                kind: 'failed',
                error: end.error ?? 'Bridge native turn failed.',
                ...(end.finalText ? { finalText: end.finalText } : {}),
              }
            : end.kind === 'completed'
              ? { kind: 'completed', finalText: end.finalText ?? '' }
              : { kind: end.kind, ...(end.finalText ? { finalText: end.finalText } : {}) };
        bridge?.finishBridge?.(outcome);
        return end;
      },
    });
    drain.registerSource(
      'agent-bridge',
      async (conversationId) => {
        if (this.disposed) return { messages: [] };
        const claimed = this.inbox.claimMidTurn(conversationId, target, { unattended: false });
        const items = claimed.flatMap((item) => {
          const meta = item.options?.onAdmission
            ? this.bridgeMeta.get(item.options.onAdmission)
            : undefined;
          return meta ? [meta] : [];
        });
        this.claimed.set(conversationId, [...(this.claimed.get(conversationId) ?? []), ...items]);
        return {
          messages: claimed.map((item) => ({
            role: 'user' as const,
            content: item.content,
            midTurn: true,
            internal: true,
          })),
        };
      },
      (conversationId, callback) =>
        this.inbox.onClaimableMidTurnAdded(
          conversationId,
          target,
          () => ({ unattended: false }),
          callback,
        ),
    );
    this.subscription = subscribeConversationSettled((id, outcome) => {
      const claimed = this.claimed.get(id);
      this.claimed.delete(id);
      for (const item of claimed ?? []) item.finishBridge?.(outcome);
    });
  }
  send(
    conversationId: string,
    text: string,
    hooks: FacadeSendOptions & { onClaimed?: () => void; internal?: boolean },
  ): Promise<ForgeRequestOutcome> {
    if (this.disposed) return Promise.reject(new Error('Bridge inbox is closed.'));
    return new Promise((resolve, reject) => {
      let settled = false;
      const pending: Pending = {
        conversationId,
        admitted: false,
        finish: (outcome) => {
          if (settled) return;
          settled = true;
          this.pending.delete(pending);
          resolve(outcome);
        },
      };
      this.pending.add(pending);
      const onAdmission: AdmissionSettle = (admission) => {
        if (settled) return;
        if (admission.kind === 'admitted') {
          pending.admitted = true;
          hooks.onStarted?.();
        } else if (admission.kind === 'claimed') {
          pending.admitted = true;
          hooks.onClaimed?.();
        } else if (admission.kind === 'refused')
          pending.finish({ kind: 'failed', error: admission.error });
      };
      this.bridgeMeta.set(onAdmission, {
        ...(hooks.internal ? { internalBridgeReply: true } : {}),
        finishBridge: pending.finish,
      });
      const options: InboxMessageOptions = {
        targetConversationId: conversationId,
        onAdmission,
      };
      try {
        const accepted = this.inbox.accept(text, 'bridge', false, options);
        if (!accepted) {
          this.pending.delete(pending);
          reject(new Error('Bridge inbox capacity reached.'));
          return;
        }
        pending.inboxId = accepted.id;
      } catch (error) {
        this.pending.delete(pending);
        reject(error);
      }
    });
  }
  async cancel(conversationId: string): Promise<void> {
    let running = false;
    for (const item of [...this.pending]) {
      if (item.conversationId !== conversationId) continue;
      running ||= item.admitted;
      if (item.inboxId) this.inbox.cancel('bridge', item.inboxId);
      item.finish({ kind: 'cancelled' });
    }
    if (running) await this.facade.cancel(conversationId);
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.subscription.dispose();
    this.inbox.dispose();
    for (const id of new Set([...this.pending].map((item) => item.conversationId)))
      void this.cancel(id).catch(this.reportError);
    this.claimed.clear();
  }
}
