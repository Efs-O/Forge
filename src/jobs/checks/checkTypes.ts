import type { JobsFetchCacheEntry, JobsFetchResult } from '../jobsFetch';

/**
 * What a check reports back to the scheduler.
 *
 * `observation` is the stable value the check tracks (a tag, a timestamp, a
 * free-space figure). The scheduler stores it as `state.last_observation` and
 * passes it back on the next run; `changed` tells the scheduler whether the
 * action should fire. Checks derive observations from every fetched body,
 * including cached bodies returned after an ETag 304.
 */
export interface CheckResult {
  /** New `last_observation`, or `null` when there is no value to record.
   * Preserve null as the first-run baseline; an empty string would trigger a false change.
   */
  observation: string | null;
  /** Whether the check reports a change worth acting on. */
  changed: boolean;
  /** One line for the run log. */
  summary: string;
}

/**
 * What the scheduler hands a check. `fetch` is the gated, ETag-cached fetch
 * (D5) — a check never calls `fetch` directly, so the host gate and the cache
 * cannot be bypassed.
 */
export interface CheckContext {
  fetch(url: string): Promise<JobsFetchResult>;
  /** The ETag cache, shared across checks for the run. */
  etagCache: Map<string, JobsFetchCacheEntry>;
  /** The allowed hosts, for error messages. */
  allowedHosts: readonly string[];
}
