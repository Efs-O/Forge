/**
 * Usage evidence readers shared by the coding benchmark.
 *
 * These deliberately follow the transcript shapes validated by CacheWarden;
 * no provider API key or CacheWarden runtime dependency is involved.
 */
import { z } from 'zod';
import { parseJson } from '../tools/jsonInput';
import { describeError } from '../util/describeError';
import { getLogger } from '../util/logger';

export interface UsageEvidence {
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens?: number;
  source: 'claude-transcript' | 'codex-rollout';
}

/** A Claude transcript line, as far as this reader looks into it. */
const claudeLineSchema = z.object({
  message: z
    .object({
      usage: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
});

/** A Codex rollout line, as far as this reader looks into it. */
const codexLineSchema = z.object({
  payload: z
    .object({
      info: z
        .object({
          last_token_usage: z.record(z.string(), z.unknown()).optional(),
        })
        .optional(),
    })
    .optional(),
});

/**
 * A transcript JSONL tail often ends in a record a CLI is still writing, so an
 * unreadable line is skipped as it was before, at debug level rather than
 * silently.
 */
function parseLine(line: string, source: string): unknown {
  const parsed = parseJson(line);
  if (!parsed.ok) {
    getLogger().debug(
      `benchmark ${source}: skipping unreadable transcript line: ${describeError(parsed.error)}`,
    );
    return undefined;
  }
  return parsed.value;
}

export function readClaudeUsage(lines: readonly string[]): UsageEvidence | undefined {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const checked = claudeLineSchema.safeParse(parseLine(lines[index], 'claude'));
    if (!checked.success) continue;
    const usage = checked.data.message?.usage;
    if (!usage) continue;
    const cachedInputTokens = number(usage.cache_read_input_tokens);
    const cacheCreationInputTokens = number(usage.cache_creation_input_tokens);
    return {
      inputTokens: number(usage.input_tokens) + cachedInputTokens + cacheCreationInputTokens,
      cachedInputTokens,
      cacheCreationInputTokens,
      source: 'claude-transcript',
    };
  }
  return undefined;
}

export function readCodexUsage(lines: readonly string[]): UsageEvidence | undefined {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const checked = codexLineSchema.safeParse(parseLine(lines[index], 'codex'));
    if (!checked.success) continue;
    const usage = checked.data.payload?.info?.last_token_usage;
    if (!usage) continue;
    return {
      inputTokens: number(usage.input_tokens),
      cachedInputTokens: number(usage.cached_input_tokens),
      source: 'codex-rollout',
    };
  }
  return undefined;
}

function number(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
