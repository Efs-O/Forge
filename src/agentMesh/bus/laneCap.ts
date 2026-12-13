/**
 * The running-chat cap, per model server (docs/plans/LANE_CAP_PLAN.md, rev 2).
 *
 * A model server serves a fixed number of chats at once: Strata's own
 * `concurrency.serving` while it runs, else the entry's `n_parallel`. An agent
 * action that would start a turn in a chat that is not running, on a server that
 * already runs as many chats as it serves, is refused here — the bus,
 * `message_chat` and the job slot check all ask this one file, and the refusal
 * sentence is written once, here. The owner is never refused; only the agent
 * paths call this.
 *
 * Nothing is stored: every check reads the running chats afresh — from this
 * window's host status (`modelDemandConversationIds`, so a chat parked on
 * `ask_user` does not count), from each peer window that answers
 * `GET /agent/chats`, and from the server's own status endpoint.
 */

import { resolveRequestModel } from '../../config/ConfigResolver';
import type { ForgeConfig, ModelConfig } from '../../config/types';
import { usesLocalGpu } from '../../backend/ModelHeuristics';
import { effectiveParallelCapacity } from '../../backend/parallelCapacity';
import { sharedModelSlots, type SharedModelSlots } from '../../backend/strataStatus';
import { modelEngineOrigin } from '../../chat/conversationModel';
import {
  folderName,
  NO_FOLDER_LABEL,
  type discoverPeers,
  type PeerContext,
} from '../../tools/messageChatPeers';
import { getLogger } from '../../util/logger';

/** Resolve a model name to its config, or nothing when the name is unknown. */
export type ModelResolver = (name: string) => ModelConfig | undefined;

/** A resolver over one config: `resolveRequestModel`, with a name that does not
 *  resolve answered as nothing rather than thrown — the same answer
 *  `resolveConversationModel` gives, and the reason two seams cannot drift. */
export function configModelResolver(config: ForgeConfig): ModelResolver {
  return (name) => {
    try {
      return resolveRequestModel(config, name);
    } catch {
      return undefined;
    }
  };
}

/** Which model server a name points at: the engine origin when the model has an
 *  endpoint (so two aliases aimed at `http://127.0.0.1:8091` are one server, and
 *  `:8094` is another), else the model's base name. Nothing for a name that
 *  resolves to no model: its server is unknown, and guessing is not evidence. */
export function modelServerKey(resolveModel: ModelResolver, name: string): string | undefined {
  const model = resolveModel(name);
  if (!model) return undefined;
  const origin = modelEngineOrigin(model);
  if (origin) return origin;
  return model.name.split('@')[0] || model.name;
}

/** One chat running a turn right now, and what it runs on. */
export interface RunningChat {
  id: string;
  title: string;
  /** The model this chat runs on, as its own window reports it. Absent when that
   *  window could not say, which means the chat cannot be charged to a server. */
  model?: string;
  /** The folder of the peer window that holds it; absent for this window's own. */
  folder?: string;
}

/** This window's chats, and which of them run a turn. */
export interface LocalChats {
  conversations: readonly { id: string; title: string; activeModel: string | null }[];
  /** Live model requests and tools, excluding question-only waits — the field
   *  `ForgeHostStatus` calls `modelDemandConversationIds`. These are the chats
   *  that COUNT against a server. */
  modelDemandConversationIds: readonly string[];
  /** Mid-turn including a chat parked on `ask_user` (`ForgeHostStatus`'s own
   *  field). Such a chat is already running, so a message to it queues behind
   *  its turn instead of starting a new one: it is never refused, but it does
   *  not count toward the total either. */
  streamingConversationIds: readonly string[];
}

/** The chats of this window plus every answering peer window's. A peer that does
 *  not answer is not counted: the check must not hang on a dead window. A chat
 *  that pins no model is reported on its window's own default model. */
export async function collectRunningChats(input: {
  local: LocalChats;
  /** What a chat of THIS window that pins no model runs on. A peer's report
   *  carries its own default, so this never reaches across windows. */
  defaultModel?: string | null | undefined;
  peerContext: PeerContext | undefined;
  discover: typeof discoverPeers;
  signal?: AbortSignal | undefined;
}): Promise<RunningChat[]> {
  const byId = new Map(input.local.conversations.map((chat) => [chat.id, chat]));
  const running: RunningChat[] = input.local.modelDemandConversationIds.flatMap((id) => {
    const conversation = byId.get(id);
    const model = conversation?.activeModel ?? input.defaultModel;
    return [
      {
        id,
        title: conversation?.title ?? '',
        ...(model ? { model } : {}),
      },
    ];
  });
  if (!input.peerContext) return running;
  const seen = new Set(running.map((chat) => chat.id));
  // Same-folder peers are kept here even though the chat-list tool drops them:
  // a chat that window holds between model calls is in neither window's own
  // demand list, and charging only the two lists undercounted the engine, so a
  // new chat got past the cap on a server that was already loaded (BL-075). The
  // `seen` set below keeps a shared chat record charged once.
  const { peers } = await input.discover(input.peerContext, input.signal, {
    includeSameWorkspacePeers: true,
  });
  for (const peer of peers) {
    const folder = peer.workspace.trim() ? folderName(peer.workspace) : NO_FOLDER_LABEL;
    for (const chat of peer.chats) {
      // A peer chat counts only when it holds model work, which is the same test
      // this window applies to its own: a chat parked on `ask_user` still reads
      // as running, and charging it made an idle server refuse with "send again
      // when one of them finishes" while nothing ran (BL-074).
      if (!chat.running || !chat.modelDemand || chat.closed || seen.has(chat.id)) continue;
      seen.add(chat.id);
      running.push({
        id: chat.id,
        title: chat.title,
        ...(chat.model ? { model: chat.model } : {}),
        folder,
      });
    }
  }
  return running;
}

/** How many chats a server serves at once, and how many it is serving now:
 *  Strata's `concurrency.serving` and `activity.in_flight` when the server
 *  answers, else the entry's `n_parallel` through `effectiveParallelCapacity`.
 *  Nothing when neither can be read — a pre-flight that cannot ask must not
 *  refuse on a guess. */
async function servingCapacity(
  config: ForgeConfig,
  model: ModelConfig,
  readSlots: (model: ModelConfig) => Promise<SharedModelSlots | undefined>,
): Promise<{ capacity: number; inFlight: number } | undefined> {
  let slots: SharedModelSlots | undefined;
  try {
    slots = await readSlots(model);
  } catch (error) {
    getLogger().debug(`[LaneCap] serving-slot read failed: ${String(error)}`);
  }
  try {
    return {
      capacity: slots?.capacity ?? effectiveParallelCapacity(config, model.name),
      inFlight: slots?.inFlight ?? 0,
    };
  } catch (error) {
    getLogger().debug(`[LaneCap] capacity read failed: ${String(error)}`);
    return undefined;
  }
}

/** One chat of the refusal list: its name, the first eight of its id, and the
 *  folder when it lives in another window. */
function describeChat(chat: RunningChat): string {
  const where = chat.folder ? ` in ${chat.folder}` : '';
  return `"${chat.title}" (${chat.id.slice(0, 8)})${where}`;
}

/** The refusal, exactly as its sender reads it: `message_chat` prefixes
 *  `Error: `, the bus answers it as HTTP 409. */
function refusalText(input: {
  model: string;
  where: string;
  count: number;
  cap: number;
  chats: readonly RunningChat[];
}): string {
  const list = input.chats.map(describeChat);
  return (
    `The model server for ${input.model} (${input.where}) is already running ${input.count} chats, ` +
    `as many as it serves at once (${input.cap})${
      list.length === 0 ? '' : `: ${list.join(', ')}`
    }. ` +
    `Nothing was opened or queued; send again when one of them finishes.`
  );
}

/** Everything one capacity check reads. `model` is the model the action would
 *  run on, resolved the way the action itself would resolve it. */
export interface LaneCapCheck {
  config: ForgeConfig;
  /** The model the action would run on. */
  model: string;
  local: LocalChats;
  peerContext: PeerContext | undefined;
  discover: typeof discoverPeers;
  signal?: AbortSignal | undefined;
  /** The chat the action aims at, when it names one. */
  targetId?: string;
  /** The live serving-slot read; defaults to Strata's `/v1/status`. */
  readSlots?: (model: ModelConfig) => Promise<SharedModelSlots | undefined>;
}

/** A chat this window says is mid-turn: live model demand, or streaming while
 *  parked on `ask_user`. A message into one of these queues behind that turn (or
 *  a steer replaces it), so it starts no new chat and is never refused. */
function alreadyRunning(local: LocalChats, targetId: string): boolean {
  return (
    local.modelDemandConversationIds.includes(targetId) ||
    local.streamingConversationIds.includes(targetId)
  );
}

/**
 * The refusal for an action that would start a turn on a model server that is
 * already at its capacity, or undefined when there is room. A model that loads
 * nothing on this machine (cloud, `provider: cli`) is never capped, and a
 * message to a chat that is already running is never refused: it queues behind
 * that chat's turn (or a steer replaces it), so it adds no running chat. That
 * includes a chat parked on `ask_user`, which is streaming but has no model
 * demand: it counts toward the total as little as a running one does not.
 */
export async function laneCapRefusal(input: LaneCapCheck): Promise<string | undefined> {
  const resolveModel = configModelResolver(input.config);
  const target = resolveModel(input.model);
  if (!target || !usesLocalGpu(target)) return undefined;
  const server = modelServerKey(resolveModel, input.model);
  if (server === undefined) return undefined;
  if (input.targetId !== undefined && alreadyRunning(input.local, input.targetId)) return undefined;
  const running = await collectRunningChats({
    local: input.local,
    defaultModel: input.config.active_model,
    peerContext: input.peerContext,
    discover: input.discover,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  if (input.targetId !== undefined && running.some((chat) => chat.id === input.targetId))
    return undefined;
  const onServer = running.filter(
    (chat) => chat.model !== undefined && modelServerKey(resolveModel, chat.model) === server,
  );
  const capacity = await servingCapacity(input.config, target, input.readSlots ?? sharedModelSlots);
  if (capacity === undefined) return undefined;
  // The chats this window can see, or whatever the port says it is serving: a
  // non-Forge caller on the same engine counts too.
  const count = Math.max(onServer.length, capacity.inFlight);
  if (count < capacity.capacity) return undefined;
  return refusalText({
    model: input.model,
    where: modelEngineOrigin(target) ?? target.name,
    count,
    cap: capacity.capacity,
    chats: onServer,
  });
}

/**
 * The running chats that sit on the same model server as `model`, for the job
 * slot check: a job on the 3060 model must not wait because two chats are
 * running on the df2 engine. A chat whose model this cannot resolve is KEPT —
 * the caller cannot prove it is on another server, and a job gate that guesses
 * wrong cuts a turn off. `ids` comes back unchanged when `model` names no
 * server, or when nothing was given to resolve the chats against.
 */
export function modelDemandOnSameServer(input: {
  resolveModel: ModelResolver;
  conversations: readonly { id: string; activeModel: string | null }[];
  ids: readonly string[];
  model: string;
  /** What a chat of this window that pins no model runs on. */
  defaultModel?: string | null | undefined;
}): string[] {
  const server = modelServerKey(input.resolveModel, input.model);
  if (server === undefined) return [...input.ids];
  const byId = new Map(input.conversations.map((chat) => [chat.id, chat]));
  return input.ids.filter((id) => {
    const name = byId.get(id)?.activeModel ?? input.defaultModel;
    if (!name) return true;
    const chatServer = modelServerKey(input.resolveModel, name);
    return chatServer === undefined || chatServer === server;
  });
}
