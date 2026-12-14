/**
 * Which server a configured model name runs on, resolved the same way the slot
 * table resolves an entry: through `mergeGroupsIntoModel`, so an engine or an
 * address that arrives from a model group or an engine definition is seen, not
 * only one typed directly on the entry.
 *
 * Both sides of the never-unload match need the same answer. The loaded side
 * (`src/vscode/mediaLifecycle.ts`) describes what is on a card; the calling
 * conversation's own reference (`mediaToolDeps.ts`) says which of those entries
 * is this turn's server and must not be unloaded. If only one side folds in
 * groups, a group-supplied endpoint appears on the loaded entry and not on the
 * own reference, the match misses, and the chat's own server is unloaded
 * mid-turn — which is the fault the identity fields exist to close.
 */
import { mergeGroupsIntoModel } from '../../config/ConfigResolver';
import { gpusOverlap } from '../../backend/poolAcquisition';
import type { ForgeConfig } from '../../config/types';

/** The server identity a name resolves to, as far as the config says it. */
export interface ModelIdentity {
  /** The `models[].engine` pointer this entry names; absent when nothing names one. */
  engine?: string;
  /** The `models[].endpoint` address, read through groups; absent when nothing names one. */
  endpoint?: string;
}

/**
 * Resolve a name to its engine and address. A profile suffix (`base@long`) falls
 * back to the entry it was built from, because that is the entry whose server the
 * turn is streaming on.
 *
 * The two halves come from different layers, and the comment on each is the
 * reason:
 * - `endpoint` is read from the RESOLVED entry, because it is a field a model may
 *   inherit from a group (`modelSchema.ts`'s `effectiveGroupField`), and an
 *   address that arrives from a group has to be seen or the match misses.
 * - `engine` is read from the RAW entry, because `mergeGroupsIntoModel`'s engine
 *   fold deliberately deletes the pointer from the flat shape it hands back — it
 *   is a config-file reference, not a fact about the model. Reading it off the
 *   merged shape would answer `undefined` for every model that names an engine,
 *   which is the whole point of the second signal.
 */
export function modelIdentity(config: ForgeConfig, name: string): ModelIdentity {
  const entry =
    config.models.find((model) => model.name === name) ??
    config.models.find((model) => model.name === name.split('@')[0]);
  if (!entry) return {};
  const merged = mergeGroupsIntoModel(config, entry);
  return {
    ...(entry.engine ? { engine: entry.engine } : {}),
    ...(merged.endpoint ? { endpoint: merged.endpoint } : {}),
  };
}

/**
 * Whether the model a conversation is generating with wants any of these cards.
 * Three answers, and the difference between them is the whole point:
 * - **No entry in this config** (`false`): a cloud model, or a name this config
 *   does not carry. It has no cards, so no render can land on top of it, and a
 *   chat running on one must not be made to wait for a render it cannot compete
 *   with.
 * - **An entry that names no cards** (`true`): the same fail-closed rule every
 *   other GPU decision in the pool applies (`gpusOverlap`), because an entry that
 *   never said which card it wants may want any of them.
 * - **An entry with cards**: plain overlap.
 *
 * This is the check that decides whether a media render runs in the foreground:
 * when this conversation's own model wants the card the render wants, a background
 * render lets the chat's next step load that model back onto the card mid-render
 * (owner's decision, 2026-12-14). It answers for a model that is **not loaded**
 * right now too, which is the second-render-in-one-turn case: the first foreground
 * render unloaded it, and the next model call will load it back regardless.
 */
export function ownModelWantsCards(
  config: ForgeConfig,
  name: string,
  cards: readonly number[],
): boolean {
  const entry =
    config.models.find((model) => model.name === name) ??
    config.models.find((model) => model.name === name.split('@')[0]);
  if (!entry) return false;
  return gpusOverlap(mergeGroupsIntoModel(config, entry).gpus, cards);
}
