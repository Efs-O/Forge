import { createHash } from 'crypto';
import type { ForgeConfig, ModelConfig } from '../config/types';
import {
  availableProfilesFor,
  deriveStaticCapabilities,
  mergeGroupsIntoModel,
} from '../config/ConfigResolver';
import { getProviderDisplayName, isCloudProvider } from '../llm/CloudProviders';
import { isOllamaCloudModel } from '../llm/ModelRouteClassifier';
import { isManagedExternalModel } from './ExternalModelServers';
import type { IBackendPool } from './BackendPool';

const MODEL_CATALOG_CONTRACT_VERSION = 1;

type ModelCatalogRoute = 'ensure' | 'chat';
type ModelCatalogAction = 'dispatch' | 'ensure' | 'wait' | 'configure' | 'none';
type ModelAvailability =
  | 'ready'
  | 'loadable'
  | 'loading'
  | 'busy'
  | 'degraded'
  | 'unavailable'
  | 'unknown';

export interface ControlModelCatalogEntry {
  id: string;
  baseModel: string;
  name: string;
  backend: string;
  provider: string;
  loaded: boolean;
  holds: number;
  servable: boolean;
  profiles: string[];
  capabilities: string[];
  route: ModelCatalogRoute;
  action: ModelCatalogAction;
  availability: ModelAvailability;
  reason?: string;
  /** True for a server Forge starts and stops itself: `openai-compatible` with
   *  `unload_path` (Strata). It is a cloud provider by `provider`, yet /ensure
   *  can bring it up, so a caller must be able to tell the two apart. */
  managed: boolean;
  /** True when the model runs on this machine. False for cloud providers without
   *  `unload_path`, `provider: cli`, `remote_start` entries and Ollama `:cloud`
   *  models — all of which cost API calls or run on another box. */
  local: boolean;
  /** GPU indexes the engine uses: the model's own `gpus`, or the engine's folded
   *  in under it (`ConfigResolver.mergeGroupsIntoModel`). Omitted when unset,
   *  which means "no card named", not "no cards". */
  gpus?: number[];
  /** A sidebar turn, delegation hold or remote lease is using this model, so
   *  unloading it would stop work in flight. Same predicate the :8798 starter
   *  uses (`ModelStarterEnsure.busyNames`). */
  turn_held: boolean;
  /** Only with `GET /models?fresh=1`, and only on `managed` entries: whether the
   *  engine's endpoint answered. Absent means nothing was probed. */
  reachable?: boolean;
  /** Short, memorable fuzzy-resolution identifier (step-1 schema field). Omitted when unset. */
  short_name?: string;
  /** Single group ("board") this model inherits from. Omitted when unset. */
  group?: string;
  /** Multiple groups this model inherits from, merge order. Omitted when unset. */
  groups?: string[];
  /** Free-tag category for the Model Manager UI. Omitted when unset. */
  category?: string;
}

export interface ControlModelCatalog {
  contractVersion: typeof MODEL_CATALOG_CONTRACT_VERSION;
  catalogVersion: string;
  models: ControlModelCatalogEntry[];
}

interface CatalogState {
  config: ForgeConfig;
  pool: IBackendPool;
  holds: ReadonlyMap<string, number>;
  loadingModels: ReadonlySet<string>;
  lastAcquiredAt: ReadonlyMap<string, number>;
  evictionGraceMs: number;
  chatAvailable: boolean;
  now?: number;
}

function localAvailability(
  model: ModelConfig,
  state: CatalogState,
): Pick<ControlModelCatalogEntry, 'availability' | 'action' | 'reason'> {
  if (state.loadingModels.has(model.name)) {
    return { availability: 'loading', action: 'wait', reason: 'backend_loading' };
  }
  if (state.pool.isLoaded(model.name)) {
    return { availability: 'ready', action: 'ensure' };
  }
  if (model.provider === 'ollama') {
    return { availability: 'loadable', action: 'ensure' };
  }

  const now = state.now ?? Date.now();
  const loaded = state.pool.loadedModelNames();
  const evictable = loaded.filter(
    (name) =>
      (state.holds.get(name) ?? 0) === 0 &&
      now - (state.lastAcquiredAt.get(name) ?? 0) >= state.evictionGraceMs,
  );
  const occupied = loaded.length - evictable.length;
  if (occupied >= (state.config.max_simultaneous_models ?? 1)) {
    return { availability: 'busy', action: 'wait', reason: 'capacity_full' };
  }
  return { availability: 'loadable', action: 'ensure' };
}

/** Whether this model runs on THIS machine. Cloud providers without an
 *  `unload_path` cost API calls; `cli` runs a subscription handle in-process;
 *  `remote_start` is another desktop's server; an Ollama `:cloud` name pulls
 *  from the Ollama cloud even though its provider says `ollama`. */
function isLocalModel(model: ModelConfig): boolean {
  return (
    model.provider !== 'cli' &&
    !model.remote_start &&
    !isOllamaCloudModel(model) &&
    !(isCloudProvider(model.provider) && !model.unload_path)
  );
}

function entryFor(model: ModelConfig, state: CatalogState): ControlModelCatalogEntry {
  // The control catalog is consumed before any dispatch occurs, so it must use
  // the same group-resolved runtime facts as ChatClient and BackendPool. Using
  // the raw model here made entries that inherit `provider` from a group appear
  // as the default llama.cpp provider.
  const resolvedModel = mergeGroupsIntoModel(state.config, model);
  const cloud = isCloudProvider(resolvedModel.provider);
  // A managed engine (Strata) is `openai-compatible`, so `cloud` is true for it
  // even though it runs here and /ensure can start it. Taking the cloud branch
  // anyway would publish `route: 'chat', servable: false` against a /ensure that
  // now answers 200, and a bench would skip the one model it needs.
  const managed = isManagedExternalModel(resolvedModel);
  // CLI agents (codex, claude-code) are driven in-process only — as sidebar
  // sessions, `ask_local_agent` delegation, or worker orchestration — never over
  // the HTTP control API. Neither /ensure (llama.cpp loader) nor /chat (cloud
  // proxy) can serve them, so the catalog must not advertise them as servable.
  const cli = resolvedModel.provider === 'cli';
  const execution = cli
    ? ({
        availability: 'unavailable',
        action: 'none',
        reason: 'cli_agent_in_process_only',
      } as const)
    : cloud && !managed
      ? state.chatAvailable
        ? ({ availability: 'ready', action: 'dispatch' } as const)
        : ({
            availability: 'unavailable',
            action: 'configure',
            reason: 'chat_proxy_unavailable',
          } as const)
      : localAvailability(model, state);
  return {
    id: model.name,
    baseModel: model.name,
    name: model.name,
    backend: resolvedModel.provider ?? 'llama.cpp',
    provider: getProviderDisplayName(resolvedModel),
    loaded: state.pool.isLoaded(model.name),
    holds: state.holds.get(model.name) ?? 0,
    servable: (!cloud || managed) && !cli,
    profiles: availableProfilesFor(state.config, model.name),
    capabilities: deriveStaticCapabilities(resolvedModel),
    route: cloud && !managed ? 'chat' : 'ensure',
    managed,
    local: isLocalModel(resolvedModel),
    turn_held: state.pool.isBusy(model.name),
    ...(resolvedModel.gpus?.length ? { gpus: [...resolvedModel.gpus] } : {}),
    ...(model.short_name ? { short_name: model.short_name } : {}),
    ...(model.group ? { group: model.group } : {}),
    ...(model.groups ? { groups: model.groups } : {}),
    ...(model.category ? { category: model.category } : {}),
    ...execution,
  };
}

/** The revision key over the entries a caller will act on. Recomputed whenever a
 *  probe adds a field, so a consumer that cached `catalogVersion` notices. */
function catalogRevision(models: ControlModelCatalogEntry[]): string {
  return createHash('sha256').update(JSON.stringify(models)).digest('hex').slice(0, 16);
}

export function buildControlModelCatalog(state: CatalogState): ControlModelCatalog {
  const models = state.config.models.map((model) => entryFor(model, state));
  return {
    contractVersion: MODEL_CATALOG_CONTRACT_VERSION,
    catalogVersion: catalogRevision(models),
    models,
  };
}

/**
 * `GET /models?fresh=1`: probe every `managed` entry's endpoint, attach the
 * answer, then re-hash the revision — `reachable` is now part of what a caller
 * acts on. Nothing is probed for a non-managed entry, and none gains the key.
 * Kept apart from `buildControlModelCatalog`, which stays synchronous for the
 * Monitor panel's in-process `status()`.
 */
export async function addReachability(
  catalog: Pick<ControlModelCatalog, 'catalogVersion' | 'models'>,
  config: ForgeConfig,
  probe: (url: string) => Promise<boolean>,
): Promise<void> {
  await Promise.all(
    catalog.models.map(async (entry) => {
      if (!entry.managed) return;
      const raw = config.models.find((model) => model.name === entry.name);
      const endpoint = raw ? mergeGroupsIntoModel(config, raw).endpoint : undefined;
      entry.reachable = endpoint ? await probe(endpoint) : false;
    }),
  );
  catalog.catalogVersion = catalogRevision(catalog.models);
}
