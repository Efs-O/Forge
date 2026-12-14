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
