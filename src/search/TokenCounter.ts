import { createHash } from 'crypto';
import { z } from 'zod';
import type { TokenCounter } from './embeddingBudget';

const CountTokensResponseSchema = z.object({ input_tokens: z.number().int().nonnegative() });

/**
 * Count with llama-server's `/tokenize` vocabulary rather than a character
 * estimate. Include special tokens to match embedding inputs; the endpoint
 * concatenates content arrays, so send one text per request. A SHA-1 cache
 * deduplicates repeat counts without occupying a model slot.
 */
export class ServerTokenCounter implements TokenCounter {
  private readonly cache = new Map<string, number>();
  private static readonly CACHE_LIMIT = 5000;

  constructor(
    private readonly baseUrlProvider: () => string,
    private readonly options: { timeoutMs?: number } = {},
  ) {}

  async count(text: string): Promise<number> {
    const key = createHash('sha1').update(text).digest('hex');
    const hit = this.cache.get(key);
    if (hit !== undefined) return hit;

    const response = await fetch(`${this.baseUrlProvider()}/tokenize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: text, add_special: true, parse_special: true }),
      ...(this.options.timeoutMs !== undefined
        ? { signal: AbortSignal.timeout(this.options.timeoutMs) }
        : {}),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      // No silent fallback to the estimator — that would reintroduce the bug.
      throw new Error(`Tokenize failed: HTTP ${response.status}${detail ? ` - ${detail}` : ''}`);
    }

    const payload = (await response.json()) as { tokens?: unknown[] };
    if (!Array.isArray(payload.tokens)) {
      throw new Error('Tokenize response had no tokens array.');
    }

    const n = payload.tokens.length;
    if (this.cache.size >= ServerTokenCounter.CACHE_LIMIT) {
      // FIFO evict the oldest entry (Map preserves insertion order).
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, n);
    return n;
  }
}

/** Measures OpenAI-compatible servers that expose Anthropic's count_tokens route. */
export class CountTokensCounter implements TokenCounter {
  constructor(
    private readonly endpointProvider: () => string,
    private readonly modelProvider: () => string,
    private readonly options: {
      apiKeyProvider?: () => string | undefined | Promise<string | undefined>;
      timeoutMs?: number;
    } = {},
  ) {}

  async count(text: string): Promise<number> {
    const endpoint = this.endpointProvider().replace(/\/+$/u, '');
    const apiKey = await this.options.apiKeyProvider?.();
    const response = await fetch(`${endpoint}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: this.modelProvider(),
        messages: [{ role: 'user', content: text }],
      }),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(
        `count_tokens failed at ${endpoint}: HTTP ${response.status}${detail ? ` - ${detail}` : ''}`,
      );
    }
    const parsed = CountTokensResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      throw new Error(`count_tokens response from ${endpoint} had no valid input_tokens integer.`);
    }
    return parsed.data.input_tokens;
  }
}
