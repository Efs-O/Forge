/**
 * The card a `message_chat action:new` raises, before it opens anything
 * (`AGENT_HANDOFF_SIMPLIFY_PLAN.md` C1).
 *
 * This is the GPU card that used to sit on `ask_local_agent`'s own gate
 * (`git show 0890f047^:src/tools/localAgentTool.ts`, lines 175-200 — the tool is
 * retired, the reason is not). `DelegationGate` is a SLOT count
 * (`max_simultaneous_models`), not a memory budget: with it set to 4 on a single
 * 16 GB card, opening a worker on another large GGUF passes every check Forge
 * makes and then thrashes WDDM instead of failing, which is the worst shape a
 * failure can take — silent. The person who knows what is already resident is
 * the user, so ask them.
 *
 * The card is keyed per target (`delegate:<model>`), because "Allow for this
 * chat" on one model must never silence another model's card. `message_chat` is
 * a `cross_chat` exit, so the key cannot come from `DELEGATE_TARGET_ARGS` (that
 * table is read only for `delegation` exits, `approvalKey.ts`): the tool names
 * the key itself, and `approvalKeysFor` takes a tool gate's own key at face
 * value. `reachesOut` stays the constant `cross_chat` the tool has always
 * declared — the taint replay in `exfilTaint.ts` keys by tool name, and an
 * argument-dependent exit would make a send and a worker look like different
 * routes through the same door.
 */

import type { ForgeConfig } from '../config/types';
import type { HostActivity } from '../sidebar/hostFacadeRoles';
import type { IBackendPool } from '../backend/poolTypes';
import type { ExfilTaintStore } from './exfilTaint';
import type { ToolApprovalMetadata } from './toolContract';
import type { MessageChatActionSidebar } from './messageChatShared';
import { actionFlags } from './messageChatSchema';
import {
  externalPrimaryConflict,
  externalPrimaryRefusal,
  handoffModelTarget,
  isSameConfiguredModel,
} from './messageChatModelGates';

/** What the gate was able to decide about the model this `new` names. */
export type NewChatGateDecision =
  /** No card: the worker loads nothing new, bills nothing this chat has not
   *  already paid for, or the handler is about to refuse the call anyway. */
  | { card: false }
  /** A card, keyed on the model it loads or reaches. */
  | { card: true; detail: string; approvalKey: string };

/**
 * The card for `action: new` with a `model`, judged from the loaded config and
 * the sending chat:
 *
 * - no `model`, or one that resolves to this chat's own model → no card. The
 *   worker reuses the engine already loaded; a card there asks the owner to
 *   approve a load that never happens.
 * - a model that loads weights → the GPU card.
 * - a billed cloud model, and this chat has taken in outside content or read a
 *   secret → the egress card [T11]. A clean chat gets nothing, as it does for
 *   every other send today.
 * - a model this chat's external engine would block outright (C2) → no card:
 *   the handler refuses below, and a card answered for a call that then refuses
 *   is a card that lied.
 *
 * `clankerMode` needs no special case: Clanker answers a keyed tool-gate card,
 * which is the "auto-approved, as today" the description tells the model.
 */
export function newChatApproval(input: {
  config: ForgeConfig;
  conversationId?: string | undefined;
  /** The `model` argument, exactly as given: an alias is resolved here, not
   *  echoed back, so the card names the model the owner is approving. */
  requestedModel?: string | undefined;
  /** This chat's own model, from the sidebar's status, when it has one. */
  senderModel?: string | undefined;
  exfilTaint?: ExfilTaintStore;
}): NewChatGateDecision {
  const { config, conversationId, requestedModel, senderModel, exfilTaint } = input;
  if (requestedModel === undefined) return { card: false };
  if (isSameConfiguredModel(config, senderModel, requestedModel)) return { card: false };
  const target = handoffModelTarget(config, requestedModel);
  if (!target) return { card: false }; // `pickWorkerModel` refuses the name first.
  if (externalPrimaryConflict(config, senderModel, target)) return { card: false };
  const approvalKey = `delegate:${target.name.toLowerCase()}`;
  if (target.usesGpu) {
    return {
      card: true,
      detail:
        `Open a new chat on "${target.name}", which loads weights into local GPU memory ` +
        'alongside the model this chat runs on. Confirm only if this machine has room for both.',
      approvalKey,
    };
  }
  if (exfilTaint?.conversationIsFlagged(conversationId)) {
    return {
      card: true,
      detail:
        `Open a new chat on "${target.name}", which bills per call, and this chat has ` +
        'outside content or a secret in it: the task text leaves to that provider.',
      approvalKey,
    };
  }
  return { card: false };
}

/**
 * The model the sending chat is itself on, read from the sidebar's status — the
 * one fact a "would this load a second engine" gate cannot work out from the
 * arguments. `undefined` when the sidebar is closed, the chat is not in its
 * status, or the read throws: a gate that cannot see the sender asks nothing it
 * would then have to answer for itself.
 */
export function senderModelOf(
  facade: Pick<HostActivity, 'status'> | undefined,
  conversationId: string | undefined,
): string | undefined {
  if (!facade || !conversationId) return undefined;
  try {
    return (
      facade.status().conversations.find((chat) => chat.id === conversationId)?.activeModel ??
      undefined
    );
  } catch {
    return undefined;
  }
}

/**
 * The two load checks a `new` that names a model passes before a chat exists
 * (`AGENT_HANDOFF_SIMPLIFY_PLAN.md` C1, C2), in the order they bite:
 *
 * 1. C2 — this chat's external engine holds the GPU, so nothing else can start.
 * 2. C1 — the same `max_simultaneous_models` slot count delegation goes through
 *    (`BackendPool.canDelegate`, which is `DelegationGate.check`), refused with
 *    the loaded models named so the sender can see what to unload.
 *
 * Returns the refusal text, or `undefined` when the model may start. It runs
 * before `pickWorkerChat`'s create so a refusal costs no chat, no counter and no
 * engine, which is the same rule `pickWorkerModel` already follows for a name
 * that points at nothing.
 */
export function newChatLoadRefusal(input: {
  config: ForgeConfig;
  requestedModel: string;
  senderModel?: string | undefined;
  /** The window's backend pool, for the slot read below. Absent means there is
   *  no slot table to read, so the check asks nothing rather than guessing a
   *  number. */
  pool: IBackendPool | undefined;
}): string | undefined {
  const { config, requestedModel, senderModel, pool } = input;
  const target = handoffModelTarget(config, requestedModel);
  if (!target) return undefined; // `pickWorkerModel` refuses the name first.
  if (isSameConfiguredModel(config, senderModel, requestedModel)) return undefined;
  if (externalPrimaryConflict(config, senderModel, target))
    return externalPrimaryRefusal(target.name);
  // A billed cloud model occupies no model slot here, and a `provider: cli`
  // entry loads nothing: neither is this check's to refuse.
  if (!target.usesGpu) return undefined;
  if (!pool) return undefined;
  const check = pool.canDelegate(senderModel ?? config.active_model ?? '', target.name);
  if (check.safe) return undefined;
  const loaded = pool.loadedModelNames();
  return (
    `Error: message_chat cannot open the new chat on ${target.name}: ` +
    `${check.reason ?? 'no free model slot.'} Loaded here: ${loaded.length > 0 ? loaded.join(', ') : 'none'}. ` +
    'Nothing was created and no counter was used.'
  );
}

/**
 * The card `message_chat` shows for one call, if any: the GPU card for
 * `action: new` (C1), and the steering card for `action: steer` unless the chat
 * that is sending runs Clanker. Moved out of the tool so the card rules sit
 * with the card they come from; the decision, the key and the wording are
 * unchanged.
 */
export function messageChatApprovalCard(input: {
  args: Record<string, unknown>;
  gateContext?: { conversationId?: string; exfilTaint?: ExfilTaintStore } | undefined;
  getConfig: (() => ForgeConfig) | undefined;
  getSidebar: () => MessageChatActionSidebar | undefined;
  exfilTaint?: ExfilTaintStore | undefined;
}): ToolApprovalMetadata | undefined {
  const { args, gateContext, getConfig, getSidebar, exfilTaint } = input;
  // C1: the GPU card that used to sit on `ask_local_agent`, now on the one
  // path that can start a worker. Keyed per target, so "Allow for this chat"
  // on one model never silences another model's card or the `steer` card.
  if (args['action'] === 'new' && typeof args['model'] === 'string' && getConfig) {
    const decision = newChatApproval({
      config: getConfig(),
      ...(exfilTaint ? { exfilTaint } : {}),
      requestedModel: args['model'],
      ...(gateContext?.conversationId ? { conversationId: gateContext.conversationId } : {}),
      senderModel: senderModelOf(getSidebar()?.getHostFacade(), gateContext?.conversationId),
    });
    if (decision.card) return { detail: decision.detail, approvalKey: decision.approvalKey };
  }
  if (args['action'] !== 'steer' || !actionFlags(getConfig).steer) return undefined;
  const sidebar = getSidebar();
  if (!sidebar) return undefined;
  // Clanker is a chat's, so it is read for the chat that is sending: a chat the
  // owner armed may interrupt another chat without asking, and one they did not
  // arm still asks, whatever another tab in the same window is doing.
  const conversationId = gateContext?.conversationId;
  if (conversationId && sidebar.getHostFacade().clankerMode(conversationId)) {
    return undefined;
  }
  return {
    detail: 'Allow this chat to interrupt another chat and send it a steering message?',
    dangerous: true,
  };
}
