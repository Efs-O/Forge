import type { ForgeConfig, ModelConfig } from '../config/types';
import { mergeGroupsIntoModel } from '../config/ConfigResolver';
import { isMonitorableModel, isRequestOnlyModel } from './monitorModelKinds';
import type { LiveOutput } from './liveOutput';
import type { MonitorPollerOptions } from './monitorPollers';
import type {
  MetricsDocument,
  MonitorModelEntry,
  MonitorModelsSnapshot,
  MonitorShownInfo,
} from './monitorTypes';
import { NOTHING_LOADED } from './monitorTypes';
import { getProviderDisplayName } from '../llm/CloudProviders';
import { isCloudModel } from '../llm/ModelRouteClassifier';
import { CLOUD_IDLE_MS, emptyCloudBlock, type CloudBlock } from './cloudState';
import type { CloudPicker } from './cloudPicker';

/** Follow active keeps a model that worked this recently: a short tool call between two
 *  generations does not hand the page to the other busy model. */
const FOLLOW_HOLD_MS = 10_000;

/**
 * Which model the Monitor shows and what the picker lists: the owner's pick, Follow active
 * (busy models first, then the local fallback), the loaded local engines and the live cloud
 * entries. The runner in `monitorPollers.ts` owns the poll loop and asks this class for the
 * shown model; the cloud memory and the live output are shared with the runner, not copied.
 */
export class MonitorModelSelection {
  private lastFollowedModel: string | undefined;
  /** The shown model whose engine document last said it was working, and when. Only a
   *  local model driven by another window reads this way: Forge sees no output for it. */
  private engineWork: { model: string; at: number } | undefined;
  /** When each request-only model (a local Ollama model) last had a request captured. Such a
   *  model has no cloud memory, so its entry lives as long as CLOUD_IDLE_MS says. */
  private readonly requestAt = new Map<string, number>();

  constructor(
    private readonly options: MonitorPollerOptions,
    private readonly cloud: CloudPicker,
    private readonly liveOutput: LiveOutput,
  ) {}

  /** The loaded monitorable entries (Strata and llama.cpp): `shown()` and `models()`
   *  both read the pick through this one list, so a pick holds while a listed model
   *  is loaded. */
  loadedMonitorableModels(): ModelConfig[] {
    const config = this.options.getConfig();
    return config.models
      .map((model) => mergeGroupsIntoModel(config, model))
      .filter(
        (model) => isMonitorableModel(model) && this.options.pool.isConfirmedLoaded(model.name),
      );
  }

  /** The config entry of a model by its name, with its group settings merged in. */
  configModel(name: string): ModelConfig | undefined {
    const config = this.options.getConfig();
    const found = config.models.find((model) => model.name === name);
    return found ? mergeGroupsIntoModel(config, found) : undefined;
  }

  /** The live models that are not local engines: a cloud model with an `ok` request in the
   *  last 15 minutes (newest first), then a request-only model (a local Ollama model) with a
   *  captured request in that window (newest first), then those a chat is running right now,
   *  so a first turn shows before its reply is done. */
  private liveRequestModels(): ModelConfig[] {
    const config = this.options.getConfig();
    const names = new Set([
      ...this.cloud.liveModels(),
      ...this.recentRequestModels(Date.now()),
      ...this.activeTurnModelNames(),
    ]);
    const models: ModelConfig[] = [];
    for (const name of names) {
      const model = this.configModel(name);
      if (model && (isCloudModel(model) || isRequestOnlyModel(config, model))) models.push(model);
    }
    return models;
  }

  /** The request-only models with a captured request in the last CLOUD_IDLE_MS, newest first.
   *  Expired entries are dropped here. */
  private recentRequestModels(now: number): string[] {
    for (const [name, at] of this.requestAt) {
      if (now - at >= CLOUD_IDLE_MS) this.requestAt.delete(name);
    }
    return [...this.requestAt].sort((a, b) => b[1] - a[1]).map(([name]) => name);
  }

  /** A request was captured for a model: a request-only model is listed while it is fresh. */
  noteRequest(model: string): void {
    this.requestAt.set(model, Date.now());
  }

  /** Whether a model is request-only: Forge sends it requests on this machine and has no
   *  engine reader for it (see `isRequestOnlyModel`). */
  isRequestOnly(model: ModelConfig): boolean {
    return isRequestOnlyModel(this.options.getConfig(), model);
  }

  /** The names of the models that live chats are running right now. */
  private activeTurnModelNames(): string[] {
    return [...(this.options.getActiveTurnModels?.().values() ?? [])];
  }

  /** The cloud card's block for a shown cloud model: its figures and the chats on it. */
  cloudBlockFor(model: ModelConfig): CloudBlock {
    const provider = getProviderDisplayName(model);
    const chats = this.activeTurnModelNames().filter((name) => name === model.name).length;
    return this.cloud.block(model.name, provider, chats) ?? emptyCloudBlock(provider, chats);
  }

  /** Forget a stored pick that names a cloud model that is not listed any more. A local
   *  pick is kept: a local engine is only unloaded, and the owner may load it again. */
  dropStalePick(): void {
    const picked = this.options.getPickedModel?.();
    if (!picked) return;
    const model = this.configModel(picked);
    if (!model || !isCloudModel(model)) return;
    if (this.liveRequestModels().some((live) => live.name === picked)) return;
    this.options.clearPickedModel?.();
  }

  /** The entry the picker and the header show for one model. A cloud model is never
   *  "not ready": it has no engine to be warming up. */
  private entryOf(model: ModelConfig): MonitorModelEntry {
    if (isCloudModel(model)) {
      return {
        name: model.name,
        displayName: `${displayNameOf(model)} · ${getProviderDisplayName(model)}`,
        port: null,
        ready: true,
      };
    }
    if (this.isRequestOnly(model)) {
      return {
        name: model.name,
        displayName: displayNameOf(model),
        port: portOfUrl(model.endpoint),
        ready: true,
      };
    }
    return {
      name: model.name,
      displayName: displayNameOf(model),
      port:
        portOfUrl(model.endpoint) ??
        portOfUrl(this.options.pool.modelBaseUrl(model.name) ?? undefined),
      ready: this.options.pool.isModelReady(model.name),
    };
  }

  /** The model the panel shows, or undefined when nothing loaded can be read.
   *  The owner's pick holds while its model is a loaded monitorable entry — ready or not —
   *  or a cloud or request-only model with a live entry; it is ignored once that model is gone.
   *  Follow active picks a busy model first (a cloud model is busy while a chat runs on
   *  it), preferring the ones that worked in the last FOLLOW_HOLD_MS (see `followedBusy`),
   *  then a loaded local engine, then the newest live cloud or request-only model, then
   *  `shownModel`. */
  shown(): ModelConfig | undefined {
    const config = this.options.getConfig();
    const monitorable = this.loadedMonitorableModels();
    const live = this.liveRequestModels();
    const picked = this.options.getPickedModel?.();
    if (picked) {
      const pickedModel = [...monitorable, ...live].find((model) => model.name === picked);
      if (pickedModel) return pickedModel;
    }
    const activeModels = new Set(this.activeTurnModelNames());
    const busy = [
      ...monitorable.filter(
        (model) =>
          this.options.pool.hasActiveTurn?.(model.name) ??
          this.options.pool.isBusy?.(model.name) ??
          false,
      ),
      ...live.filter((model) => activeModels.has(model.name)),
    ];
    if (busy.length > 0) {
      const chosen = this.followedBusy(busy, config.active_model);
      this.lastFollowedModel = chosen.name;
      return chosen;
    }
    if (monitorable.length > 0) {
      const ready = monitorable.filter((model) => this.options.pool.isModelReady(model.name));
      const chosen = ready.length
        ? (ready.find((model) => model.name === config.active_model) ?? ready[0])
        : (monitorable.find((model) => model.name === config.active_model) ?? monitorable[0]);
      this.lastFollowedModel = chosen.name;
      return chosen;
    }
    // Idle with no confirmed local engine: the first live cloud or request-only model (cloud
    // ones by their latest `ok` request, then request-only ones by their latest request). A
    // confirmed local engine wins, above.
    const liveIdle = live[0];
    if (liveIdle) {
      this.lastFollowedModel = liveIdle.name;
      return liveIdle;
    }
    const fallback = shownModel(this.options, config);
    this.lastFollowedModel = fallback?.name;
    return fallback;
  }

  /** Follow active among busy models: the ones that worked in the last FOLLOW_HOLD_MS, or
   *  every busy one when none did. Within that list the followed model stays (sticky),
   *  then the configured active model, then the first. */
  private followedBusy(busy: ModelConfig[], activeModel: string | null): ModelConfig {
    const now = Date.now();
    const producing = busy.filter((model) => {
      const at = this.workedAt(model.name);
      return at !== undefined && now - at <= FOLLOW_HOLD_MS;
    });
    const pool = producing.length > 0 ? producing : busy;
    const sticky = this.lastFollowedModel
      ? pool.find((model) => model.name === this.lastFollowedModel)
      : undefined;
    return sticky ?? pool.find((model) => model.name === activeModel) ?? pool[0];
  }

  /** When a model last worked: its latest streamed output, or its engine document saying so. */
  private workedAt(model: string): number | undefined {
    const times = [
      this.liveOutput.lastOutputAt(model),
      this.engineWork?.model === model ? this.engineWork.at : undefined,
    ].filter((at): at is number => at !== undefined);
    return times.length > 0 ? Math.max(...times) : undefined;
  }

  /** Remember the shown model's engine document when it reports generating or reading. */
  noteEngineWork(model: string, metrics: MetricsDocument): void {
    if (metrics === NOTHING_LOADED) return;
    const state = metrics.live?.state;
    if (state === 'generating' || state === 'reading') this.engineWork = { model, at: Date.now() };
  }

  /** The picker's list, the effective pick and the shown model's header info (F4).
   *  The stored pick is echoed only while its model is listed, matching `shown()`. */
  models(): MonitorModelsSnapshot {
    this.dropStalePick();
    // Local engines by port, then cloud models by name: the order never follows the config.
    const local = this.loadedMonitorableModels().map((model) => ({
      model,
      entry: this.entryOf(model),
    }));
    local.sort((a, b) => comparePickerEntries(a.entry, b.entry));
    const remote = this.liveRequestModels()
      .sort((a, b) => displayNameOf(a).localeCompare(displayNameOf(b)))
      .map((model) => ({ model, entry: this.entryOf(model) }));
    const rows = [...local, ...remote];
    const listed = rows.map((row) => row.model);
    const entries: MonitorModelEntry[] = rows.map((row) => row.entry);
    const picked = this.options.getPickedModel?.();
    const shown = this.shown();
    const shownInfo: MonitorShownInfo | null = shown ? this.entryOf(shown) : null;
    return {
      models: entries,
      picked: picked && listed.some((model) => model.name === picked) ? picked : null,
      shown: shownInfo,
    };
  }
}

/**
 * The model the panel shows: the serving model first, the active one among equals.
 * An external engine stopped outside Forge stays "loaded" as unknown.
 */
export function shownModel(
  options: MonitorPollerOptions,
  config: ForgeConfig,
): ModelConfig | undefined {
  const loaded = config.models
    .map((model) => mergeGroupsIntoModel(config, model))
    .filter((model) => options.pool.isConfirmedLoaded(model.name));
  if (!loaded.length) return undefined;
  const ready = loaded.filter((model) => options.pool.isModelReady(model.name));
  if (ready.length) {
    return ready.find((model) => model.name === config.active_model) ?? ready[0];
  }
  return loaded.find((model) => model.name === config.active_model) ?? loaded[0];
}

/** Picker order for local engines: by port ascending, no port last, ties by display name. */
function comparePickerEntries(a: MonitorModelEntry, b: MonitorModelEntry): number {
  if (a.port !== b.port) {
    if (a.port === null) return 1;
    if (b.port === null) return -1;
    return a.port - b.port;
  }
  return a.displayName.localeCompare(b.displayName);
}

/** The name the header and the picker show: the config's `display_name` when the
 *  owner set one, the config name otherwise (the pattern every other surface uses). */
function displayNameOf(model: ModelConfig): string {
  return model.display_name?.trim() || model.name;
}

/** The port of an endpoint or base URL, for the header's `:<port>` (F4). Null when
 *  there is no address to read one from. */
function portOfUrl(url: string | undefined): number | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.port) return Number(parsed.port);
    return parsed.protocol === 'https:' ? 443 : 80;
  } catch {
    return null;
  }
}
