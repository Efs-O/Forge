import type { CompactionEvent } from '../sidebar/compaction/CompactionService';

/** Auto successes are buffered; failures flush pending successes then report.
 * Suppress remote and sidebar events because their callers already handle them.
 * Return the message decision without sending; transport lifecycle belongs to
 * `RemoteRuntime`.
 */
export function remoteCompactionNotice(event: CompactionEvent): string | undefined {
  if (event.trigger !== 'auto') return undefined;
  if (event.phase !== 'finished') return undefined;
  if (event.outcome === 'failed') return 'Forge: compaction failed.';
  return undefined;
}

/**
 * The aggregated line for N completed auto-compactions. One compaction keeps
 * the original singular wording; several collapse into a single count.
 */
export function compactionAggregationText(count: number): string {
  return count === 1 ? 'Forge: compaction complete.' : `Forge: ${count} compactions complete.`;
}
