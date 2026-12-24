import { compact, exchangeLogPaths, type ExchangeLogDeps } from './exchangeLog';
import { pruneStaleVerdicts } from './verdictArtifact';

/** How often the window that owns the bus runs {@link runMeshMaintenance}. The
 *  exchange log's own backstop is 24 hours and an unread verdict's is the same,
 *  so a quarter-hour pass bounds both with no delay anyone can see. (The service
 *  this replaces ran every minute and rewrote the whole log each time.) */
export const MESH_MAINTENANCE_INTERVAL_MS = 15 * 60_000;

export interface MeshMaintenanceResult {
  removedVerdicts: number;
  removedExchanges: number;
  removedEvents: number;
}

/** One housekeeping pass over the bus folder: drop retained answers nobody ever
 *  read, then compact the exchange log. The order is the point — compaction
 *  keeps every exchange whose verdict file still exists, so pruning first is
 *  what lets those exchanges leave the log too. `compact` takes the
 *  interprocess lock, so two windows never rewrite at once.
 *
 *  This is the caller the log's compaction has been waiting for since the alias
 *  layer's own maintenance service (`src/vscode/meshMaintenance.ts`, deleted by
 *  `538f0de8`) went with it: without a caller `exchanges.jsonl` only grows, every
 *  bus read re-parses the whole file, and an exchange that never finishes never
 *  gets its M8 `timeout` row, so it reads as `running` forever. */
export async function runMeshMaintenance(
  busRoot: string,
  deps: ExchangeLogDeps = {},
  now: number = Date.now(),
): Promise<MeshMaintenanceResult> {
  const removedVerdicts = await pruneStaleVerdicts(busRoot, now, deps);
  const result = await compact(exchangeLogPaths(busRoot), { now }, deps);
  return {
    removedVerdicts,
    removedExchanges: result.removedExchanges,
    removedEvents: result.removedEvents,
  };
}
