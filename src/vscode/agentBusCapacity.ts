/** The one capacity pre-flight the agent routes share (docs/plans/LANE_CAP_PLAN.md
 * rev 2). Split out of `agentRouteDeps.ts` because it is the whole answer to
 * "may this agent action start a turn right now", and both gates ask it:
 * `admitInboundMessage` (the bus, and every peer window's `message_chat`) before
 * it opens or queues anything, and `message_chat` in this window through
 * `agentMesh/bus/laneCap.ts` directly.
 *
 * Each answer is the whole sentence the sender reads — admission throws the list
 * as the 409 body — so the open-tab wording lives here, not in admission. Two
 * things can stop an action: the window has no tab to give a `--new`, or the
 * model server the turn would run on already runs as many chats as it serves at
 * once.
 */
import type { ForgeConfig, ModelConfig } from '../config/types';
import { laneCapRefusal } from '../agentMesh/bus/laneCap';
import { discoverPeers, peerContextFor } from '../tools/messageChatPeers';
import type { SelfWindow } from '../agentMesh/bus/selfWindow';
import { sharedModelSlots, type SharedModelSlots } from '../backend/strataStatus';
import type { ForgeHostFacade } from '../sidebar/ForgeHostFacade';

/** What the pre-flight reads from the window: its sidebar (the open-tab cap and
 *  the chats running a turn), its config, and its bus address. */
export interface AgentBusCapacityHosts {
  getFacade(): ForgeHostFacade;
  getConfig(): ForgeConfig;
  getSelfWindow?: () => SelfWindow | undefined;
  /** The live serving-slot read; defaults to Strata's `/v1/status`. A seam so a
   *  test can answer it instead of reaching whatever engine happens to own the
   *  port while the suite runs. */
  readSlots?: (model: ModelConfig) => Promise<SharedModelSlots | undefined>;
}

/** The question an agent action asks before it opens or queues anything. */
export interface CapacityQuestion {
  activate?: boolean;
  newChat?: boolean;
  targetConversationId?: string;
  model?: string;
}

/** The model this action would run on: the one a `--new` names, else the chat it
 *  aims at (the model `--model` switches it to, else that chat's own model, else
 *  this window's active model), else nothing. Nothing to name means no server to
 *  charge, so no refusal.
 *
 *  `--model` wins over the chat's own pin on an existing chat too:
 *  `resolveSubmissionConversation` (`agentBusSubmission.ts`) applies it before
 *  the turn starts, so it is the server that would run the turn. Ignoring it let
 *  a full server take a third chat, and refused a switch to one with room. */
function capacityModel(
  config: ForgeConfig,
  conversations: readonly { id: string; activeModel: string | null }[],
  options?: CapacityQuestion,
): string | undefined {
  if (options?.newChat) return options.model ?? config.active_model ?? undefined;
  if (options?.targetConversationId === undefined) return undefined;
  const wanted = options.targetConversationId;
  return (
    options.model ??
    conversations.find((chat) => chat.id === wanted)?.activeModel ??
    config.active_model ??
    undefined
  );
}

/** Why this action may not start a turn, each reason as the whole sentence the
 *  sender reads; EMPTY when it may. The tab cap is asked first because it is
 *  local and its answer needs no network: a window out of tabs is refused
 *  without paying for the peer and server reads the slot check needs. */
export async function capacityBlockers(
  hosts: AgentBusCapacityHosts,
  options?: CapacityQuestion,
): Promise<string[]> {
  if (options?.newChat) {
    const blockers = hosts.getFacade().chatCapBlockers({ activate: options.activate ?? true });
    if (blockers.length > 0)
      return [
        `Forge cannot open a new chat — ${blockers.join(', ')}. Close or archive a chat in that window, then send again. This message was not queued.`,
      ];
  }
  const config = hosts.getConfig();
  const status = hosts.getFacade().status();
  const model = capacityModel(config, status.conversations, options);
  if (model === undefined) return [];
  const refusal = await laneCapRefusal({
    config,
    model,
    local: status,
    peerContext: peerContextFor(() => hosts.getConfig(), hosts.getSelfWindow?.()),
    discover: discoverPeers,
    readSlots: hosts.readSlots ?? sharedModelSlots,
    ...(options?.targetConversationId === undefined
      ? {}
      : { targetId: options.targetConversationId }),
  });
  return refusal ? [refusal] : [];
}
