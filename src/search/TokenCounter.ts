import { createHash } from 'crypto';
import { z } from 'zod';
import type { TokenCounter } from './embeddingBudget';
import { readResponseJson } from '../util/jsonInput';

/** llama-server's `POST /tokenize`, narrowed to the one field read. */
export const tokenizeResponseSchema = z.object({
  tokens: z.array(z.unknown()).exactOptional(),
});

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

  async count(text: string, signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    const key = createHash('sha1').update(text).digest('hex');
    const hit = this.cache.get(key);
    if (hit !== undefined) return hit;

    const timeoutSignal =
      this.options.timeoutMs !== undefined
        ? AbortSignal.timeout(this.options.timeoutMs)
        : undefined;
    const requestSignal =
      signal && timeoutSignal
        ? AbortSignal.any([signal, timeoutSignal])
        : (signal ?? timeoutSignal);

    const response = await fetch(`${this.baseUrlProvider()}/tokenize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: text, add_special: true, parse_special: true }),
      ...(requestSignal ? { signal: requestSignal } : {}),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      // No silent fallback to the estimator — that would reintroduce the bug.
      throw new Error(`Tokenize failed: HTTP ${response.status}${detail ? ` - ${detail}` : ''}`);
    }

    const parsed = tokenizeResponseSchema.safeParse(await readResponseJson(response));
    const tokens = parsed.success ? parsed.data.tokens : undefined;
    if (!Array.isArray(tokens)) {
      throw new Error('Tokenize response had no tokens array.');
    }

    const n = tokens.length;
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

  async count(text: string, signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    const endpoint = this.endpointProvider().replace(/\/+$/u, '');
    const apiKey = await this.options.apiKeyProvider?.();
    signal?.throwIfAborted();
    const timeoutSignal = AbortSignal.timeout(this.options.timeoutMs ?? 10_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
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
      signal: requestSignal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(
        `count_tokens failed at ${endpoint}: HTTP ${response.status}${detail ? ` - ${detail}` : ''}`,
      );
    }
    const parsed = CountTokensResponseSchema.safeParse(await readResponseJson(response));
    if (!parsed.success) {
      throw new Error(`count_tokens response from ${endpoint} had no valid input_tokens integer.`);
    }
    return parsed.data.input_tokens;
  }
}
