import type { GpuInfo } from '../system/systemProbes';
import type { CloudBlock } from './cloudState';

/** The GPU rows a reading carries beside the engine's own numbers. */
export type GpuProbeResult = { gpus: GpuInfo[]; error?: string };

export interface SlotStats {
  active: number;
  total: number;
  slots: Array<{
    /** The slot's id as llama-server numbers it (its index when the reply has none). */
    id: number;
    /** `processing` while the slot runs a task, else `idle`. */
    state: string;
    /** Tokens the slot has read (`n_past`), or null when the reply does not say. */
    used: number | null;
    /** The slot's context size (`n_ctx`), or null when the reply does not say. */
    size: number | null;
    /** Tokens the slot has generated for its current task (`next_token[0].n_decoded`, else
     *  the top-level `n_decoded`), or null when the reply carries neither. */
    decoded: number | null;
  }>;
}
export interface UpsStats {
  values: Record<string, string>;
  error?: string;
}
/** CPU package sensors from LibreHardwareMonitor's local web server. */
export interface CpuStats {
  tempC: number | null;
  powerW: number | null;
  /** The fastest core's clock right now, in MHz. */
  clockMhz: number | null;
  error?: string;
}
/**
 * One Monitor reading, in the shape Strata's `GET /metrics` answers: the page is
 * Strata's, so the host sends Strata's document. With a Strata engine the host passes
 * the server's JSON through whole; for a llama.cpp engine `llamaMetricsShape.ts`
 * builds the same keys from what Forge can read. A key with no source stays absent —
 * the page hides the card rather than showing a made-up zero.
 */
export interface MetricsDocument {
  engine?: Record<string, unknown>;
  live?: Record<string, unknown>;
  requests?: unknown[];
  requests_kept?: number;
  conversation_cache?: Record<string, unknown> | null;
  totals?: Record<string, unknown>;
  monitor_totals?: Record<string, unknown>;
  monitor_totals_reset?: boolean;
  hardware?: Record<string, unknown>;
  hardware_static?: Record<string, unknown>;
  history?: Record<string, unknown>;
  time?: number;
  forge?: Record<string, unknown>;
  ups?: Record<string, unknown> | null;
  /** Set for a cloud model's view (`cloudState.ts`): the cloud card's figures. Absent for
   *  a local engine, which is how the page tells the two views apart. */
  cloud?: CloudBlock | null;
  /** Set instead of metrics when there is nothing to show, so the page can say why. */
  error?: string;
  /** Set on the reading that follows a Clear whose reset the engine refused, so the page
   *  can say the totals did not reset instead of swallowing the failure. */
  clear_error?: string;
  /** Persistent empty state: nothing to show (no model loaded, or no reader for the model),
   *  so the page clears its cards. A transient failure never sets it. */
  blank?: boolean;
  /** A line the page shows in the state detail, e.g. why only machine data is shown. */
  notice?: string;
  [key: string]: unknown;
}
/**
 * One loaded monitorable entry (Strata or llama.cpp) the Monitor's picker lists (F4):
 * the config name (the id sent back on `pick`), the display name the header shows, its
 * port, and whether its engine is ready.
 */
export interface MonitorModelEntry {
  name: string;
  displayName: string;
  port: number | null;
  ready: boolean;
}

/** What the header names: the model being shown and whether it is ready. A loaded
 *  model that is not ready is flagged with a yellow dot and `"not ready"` title. */
export interface MonitorShownInfo {
  name: string;
  displayName: string;
  port: number | null;
  ready: boolean;
}

/** The panel layout (F3): kept in the extension's globalState across panel close and
 *  window reload, sent to the page on `ready`, written back on every change. A key
 *  set to null is cleared ("Reset layout" clears all three). */
export interface MonitorLayoutState {
  cardOrder: string[] | null;
  hiddenCards: string[] | null;
  gpu: string | null;
}

/** The models/pick/shown snapshot the host posts so the header and the picker (F4)
 *  match what is loaded, whatever pick the owner made. */
export interface MonitorModelsSnapshot {
  models: MonitorModelEntry[];
  picked: string | null;
  shown: MonitorShownInfo | null;
}

export type MonitorPanelToHost =
  | { type: 'ready' }
  | { type: 'monitorClear' }
  /** The picker's choice (F4): a model name, or null for "Follow active". */
  | { type: 'pick'; model: string | null }
  /** The page's layout after a drag, a hide, a GPU pick or Reset layout (F3). */
  | { type: 'monitorLayout'; layout: MonitorLayoutState };
export type MonitorHostToPanel =
  | { type: 'monitorMetrics'; metrics: MetricsDocument }
  | { type: 'monitorLayout'; layout: MonitorLayoutState }
  | {
      type: 'monitorModels';
      models: MonitorModelEntry[];
      picked: string | null;
      shown: MonitorShownInfo | null;
    };

export function noStatsReaderMessage(model: string): string {
  return `No stats reader set for "${model}": add stats: llama or stats: strata to its engine in ~/.forge/policy.yaml.`;
}

/** What the panel says when no loaded model can be read — the state after every model
 *  was unloaded while the page was open. */
export function noModelLoadedMessage(): string {
  return 'Nothing is loaded, so the Monitor has nothing to show. Load a model to see its numbers.';
}

/**
 * The document a reader sends when no loaded model can be read. Silence would leave the
 * page showing the reading of a model that is gone: it keeps the last document it was
 * sent until a new one replaces it, so "nothing loaded" has to arrive as a document.
 */
export const NOTHING_LOADED: MetricsDocument = { error: noModelLoadedMessage(), blank: true };
