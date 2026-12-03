/** Formats durations at or above `floorMs`; shorter spans are omitted because
 * their measured precision is not useful. Raise the floor for stricter callers.
 */
export function formatDuration(ms: number | undefined, floorMs = 100): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < floorMs) return undefined;
  const seconds = ms / 1000;
  return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} s`;
}
