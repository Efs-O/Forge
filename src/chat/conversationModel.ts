/** Which model a conversation would use right now, resolved one way for every
 *  seam that asks. The contact-prompt slot gate and the Strata busy hint both
 *  need "which model is this other chat on", and two answers would drift.
 *
 *  This file sits outside `sidebar/` on purpose: `sidebar/compaction/` and
 *  `sidebar/conversation/` are fenced so they reach the host only through the
 *  files `scripts/check-cycles.mjs` names, and both groups need this precedence.
 *  A shared leaf outside the fence keeps both lists as they were measured.
 */
import type { ForgeConfig, ModelConfig } from '../config/types';
import type { ConversationRuntime } from '../sidebar/conversation/sessionTypes';
import { resolveRequestModel } from '../config/ConfigResolver';

/** Resolves a conversation id to its runtime object. A seam passes a *getter*
 *  for this, not the function itself: the lookup is wired after construction
 *  (see `contactPrompt.ts`), so capturing it early freezes it at `null`. */
export type ConversationLookup = (id: string) => ConversationRuntime | undefined;

/**
 * Which model a conversation would use for its next request, before any
 * resolution: that chat's own `active_model`, else the config's active model.
 *
 * The one place this precedence is written. Some seams then resolve the name
 * through `resolveRequestModel`, some flatten `@profile` with `baseOf` first,
 * and some only need the name — what must not drift is which chat is being
 * asked about, so every one of them takes the name from here. `undefined` when
 * the chat names nothing, `null` when it falls back to a config with no active
 * model (`ActiveModelSchema.default(null)`), which is what the call sites
 * already compared against.
 */
export function conversationModelName(
  config: ForgeConfig,
  conv: ConversationRuntime | undefined,
): string | null | undefined {
  return conv?.active_model ?? config.active_model;
}

/**
 * The model a conversation would use for its next request: that chat's own
 * `active_model`, else the config's active model, flattened exactly as a
 * request would flatten it (group and profile overlays included).
 *
 * Undefined when nothing names a model, or when the name does not resolve. A
 * caller that counts chats by what they run must not count an unresolvable
 * chat: its engine is unknown, and guessing is not evidence of load.
 */
export function resolveConversationModel(
  config: ForgeConfig,
  conversationId: string,
  lookup: ConversationLookup | null | undefined,
): ModelConfig | undefined {
  const name = conversationModelName(config, lookup?.(conversationId));
  if (!name) return undefined;
  try {
    return resolveRequestModel(config, name);
  } catch {
    return undefined;
  }
}

/**
 * The engine a model's requests go to, as its endpoint origin.
 *
 * Two chats share one engine's serving slots only when their endpoints have
 * the same origin, so `http://127.0.0.1:8092` and `http://127.0.0.1:8092/`
 * (and any path or query on that host and port) are one engine. Undefined
 * when the model names no endpoint, or the endpoint cannot be parsed.
 */
export function modelEngineOrigin(model: ModelConfig | undefined): string | undefined {
  if (!model?.endpoint) return undefined;
  try {
    return new URL(model.endpoint).origin;
  } catch {
    return undefined;
  }
}
