/** Report server-provided cached and evaluated prompt token counts. */

export interface PromptCacheStats {
  promptTokens: number;
  cachedTokens: number;
  /** Tokens the server had to run through the model this request. */
  evaluatedTokens: number;
  /** 0-1. Zero when the prompt is empty, rather than NaN. */
  hitRate: number;
}

/** The provider's raw cache count, shared by UI reporting and request logs. */
export function readCachedPromptTokens(usage: unknown): number | undefined {
  if (typeof usage !== 'object' || usage === null) return undefined;
  const details = (usage as Record<string, unknown>)['prompt_tokens_details'];
  return readNumber(details, 'cached_tokens');
}

/** The `usage` shape is provider-defined, so every field is probed, not typed. */
function readNumber(source: unknown, key: string): number | undefined {
  if (typeof source !== 'object' || source === null) return undefined;
  const value = (source as Record<string, unknown>)[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Returns undefined rather than zeroes when the provider does not report cache
 * reuse — a cloud provider, or an older llama.cpp. "Not reported" and "nothing
 * was cached" are opposite diagnoses and must not render the same.
 */
export function readPromptCacheStats(usage: unknown): PromptCacheStats | undefined {
  const promptTokens = readNumber(usage, 'prompt_tokens');
  if (promptTokens === undefined) return undefined;

  const cachedTokens = readCachedPromptTokens(usage);
  if (cachedTokens === undefined) return undefined;

  // Clamped: a provider reporting cached > prompt would otherwise produce a
  // negative "evaluated" that reads as a Forge bug.
  const cached = Math.max(0, Math.min(cachedTokens, promptTokens));
  return {
    promptTokens,
    cachedTokens: cached,
    evaluatedTokens: promptTokens - cached,
    hitRate: promptTokens > 0 ? cached / promptTokens : 0,
  };
}

/** One line, no prompt contents — this runs on every request. */
export function formatPromptCacheStats(stats: PromptCacheStats): string {
  const pct = (stats.hitRate * 100).toFixed(1);
  return (
    `[cache] prompt=${stats.promptTokens} cached=${stats.cachedTokens} (${pct}%) ` +
    `evaluated=${stats.evaluatedTokens}`
  );
}
