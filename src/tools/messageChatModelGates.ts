/**
 * What a `message_chat action:new model:` name costs, decided before anything is
 * opened (`AGENT_HANDOFF_SIMPLIFY_PLAN.md` C1, C2).
 *
 * Two questions, both answered from the loaded config alone, because both are
 * asked twice with different consequences:
 *
 * - `approval()` asks it to decide whether the call needs the GPU card. A card
 *   on this chat's own model or on a model that bills per call would ask the
 *   owner to approve a load that never happens.
 * - the handler asks it again before opening anything, because a worker on a
 *   second GPU model cannot start at all while this chat's engine holds the
 *   card (C2), and a chat opened to refuse is a chat somebody has to close.
 *
 * The classification reuses the two checks the rest of the hand-off path uses —
 * `listEligibleDelegationTargets` for "does this load weights" (the check the
 * retired `ask_local_agent` gated on, so the card cannot disagree with the
 * pool), and `isManagedExternalModel` for "is this a Strata/Maya engine", the
 * same predicate `ExternalModelServers` and `list_agent_targets` read.
 */

import { isManagedExternalModel } from '../backend/ExternalModelServers';
import { mergeGroupsIntoModel } from '../config/ConfigResolver';
import { resolvesToConfiguredModel } from '../config/modelReferences';
import type { ForgeConfig } from '../config/types';
import { listEligibleDelegationTargets } from '../agentMesh/links/eligibility';
import { gpusOverlap } from '../backend/poolAcquisition';

/** One configured model the new chat could be pinned to. */
export interface HandoffModelTarget {
  /** The canonical `config.models[].name` the alias or `model@profile` resolved
   *  to — what `list_agent_targets` prints and what a card can be keyed by. */
  name: string;
  /** True for anything that takes GPU or RAM here: a llama.cpp/Ollama GGUF, or
   *  a managed external engine whose own server process holds the card. False
   *  for a billed cloud provider and for a `provider: cli` entry, which runs
   *  under its own subscription and loads nothing into this machine's models. */
  usesGpu: boolean;
  /** A managed external engine (Strata, Maya): `openai-compatible` with an
   *  `unload_path`. Its server holds the GPU for whoever is streaming on it. */
  managedExternal: boolean;
}

/** The target when the name resolves to a configured model, or `undefined` when
 *  it resolves to nothing (an unknown or ambiguous name), which is the answer
 *  that asks nothing and refuses nothing — `pickWorkerModel` already refuses it
 *  before this is reached. */
export function handoffModelTarget(
  config: ForgeConfig,
  requested: string,
): HandoffModelTarget | undefined {
  const name = resolvesToConfiguredModel(config, requested);
  if (!name) return undefined;
  const entry = config.models.find((model) => model.name === name);
  if (!entry) return undefined;
  const merged = mergeGroupsIntoModel(config, entry);
  const managedExternal = isManagedExternalModel(merged);
  // The eligibility list is the pool's own answer on what loads weights, and it
  // skips entries the pool would refuse to load; a skipped entry that is a
  // managed external still holds a card, and one that is not is treated as
  // loading weights, so the card fails closed rather than open.
  const eligible = listEligibleDelegationTargets(config).find((target) => target.name === name);
  const usesGpu = managedExternal || (eligible ? eligible.localWeights : entry.provider !== 'cli');
  return { name, usesGpu, managedExternal };
}

/** Does this name point at the same configured model this chat already runs on?
 *  Compared on the resolved canonical name, so an alias, a `short_name` or a
 *  `model@profile` that names the chat's own model is the no-load case it really
 *  is: no card, no slot, no C2 refusal. */
export function isSameConfiguredModel(
  config: ForgeConfig,
  senderModel: string | undefined,
  requested: string,
): boolean {
  if (!senderModel) return false;
  const sender = resolvesToConfiguredModel(config, senderModel);
  const target = resolvesToConfiguredModel(config, requested);
  return target !== undefined && sender !== undefined && sender === target;
}

/** The origin of a managed external entry's `endpoint`, or `undefined` when the
 *  model is not a managed external or its endpoint cannot be parsed. Two entries
 *  with the same origin address the same server process (`ExternalModelServers.sameEndpointOrigin`),
 *  so a second one loads nothing new and starts no second holder. */
function endpointOriginOf(config: ForgeConfig, name: string): string | undefined {
  const entry = config.models.find((model) => model.name === name);
  if (!entry) return undefined;
  const merged = mergeGroupsIntoModel(config, entry);
  if (!isManagedExternalModel(merged) || !merged.endpoint) return undefined;
  try {
    return new URL(merged.endpoint).origin;
  } catch {
    // An endpoint this file cannot parse cannot prove it is shared either: the
    // caller refuses, which is the answer that starts nothing.
    return undefined;
  }
}

/** The device indexes the model's engine claims, or `undefined` when the engine
 *  says nothing. Same source the pool reads (`ModelConfig.gpus`, folded by
 *  `mergeGroupsIntoModel`), so the gate and the unload it mirrors agree. */
function gpusOf(config: ForgeConfig, name: string): readonly number[] | undefined {
  const entry = config.models.find((model) => model.name === name);
  if (!entry) return undefined;
  return mergeGroupsIntoModel(config, entry).gpus;
}

/**
 * C2: the worker on `target` cannot start while this chat runs on a managed
 * external engine. The parent's turn hold outlives the `message_chat` call, and
 * any local load with a live hold throws `externalHoldConflict` at once, without
 * waiting; a different managed model on shared GPUs fails the same way in
 * `prepareExternalForRequest`, which unloads every server whose cards overlap
 * the requested one and refuses when a hold still covers one of them. So the
 * refusal is made here, before a chat is opened, rather than letting the worker's
 * first message die on the hold.
 *
 * Not refused: this chat's own model (loads nothing), a billed cloud model (no
 * GPU at all), another entry on the SAME endpoint origin (the same server
 * process, so no second holder), and an engine whose `gpus` share no card with
 * this chat's — which is exactly the case the pool already allows, so the gate
 * must not be stricter than the unload it copies.
 */
export function externalPrimaryConflict(
  config: ForgeConfig,
  senderModel: string | undefined,
  target: HandoffModelTarget,
): boolean {
  if (!senderModel) return false;
  const sender = handoffModelTarget(config, senderModel);
  if (!sender?.managedExternal) return false;
  if (sender.name === target.name) return false;
  if (!target.usesGpu) return false;
  // A local load with a live hold is refused whatever the cards are: that is the
  // pool's own rule, and it holds even for a model needing a card the engine
  // does not. It must be checked BEFORE the origin comparison, or an unparseable
  // endpoint lets it through by proving nothing about either side.
  if (!target.managedExternal) return true;
  // Two `undefined` origins prove nothing about either server: a missing or
  // unparseable endpoint must not read as "the same process". Only a known origin
  // shared by both sides earns the exemption.
  const senderOrigin = endpointOriginOf(config, sender.name);
  if (senderOrigin && senderOrigin === endpointOriginOf(config, target.name)) return false;
  return gpusOverlap(gpusOf(config, sender.name), gpusOf(config, target.name));
}

/**
 * The refusal `externalPrimaryConflict` answers with, pinned verbatim by
 * `AGENT_HANDOFF_SIMPLIFY_PLAN.md` C2 and by
 * `test/unit/MessageChatWorkerHandoff.test.ts` with `toBe`. It is a sentence, not
 * an `Error:` line and not a refusal plus the chat list: nothing was created, so
 * the list would point at chats this call never touched.
 */
export function externalPrimaryRefusal(model: string): string {
  return (
    `${model} needs the GPU that this chat's engine holds, so it cannot start while this chat ` +
    "runs. Use this chat's model or a cloud model (list_agent_targets)."
  );
}
