import {
  DEFAULT_PROMPT_STYLE,
  formatDocument,
  formatQuery,
  type EmbeddingPromptStyle,
} from './embeddingPrompts';
import {
  DEFAULT_EMBEDDING_WINDOW,
  estimateTokens,
  maxPossibleTokens,
  type TokenCounter,
} from './embeddingBudget';
import { z } from 'zod';
import { readResponseJson } from '../util/jsonInput';

const DEFAULT_EMBEDDING_REQUEST_TIMEOUT_MS = 60_000;

/** OpenAI-compatible `POST /v1/embeddings`, narrowed to the fields read. */
export const embeddingResponseSchema = z.object({
  data: z
    .array(
      z.object({
        index: z.number().exactOptional(),
        embedding: z.array(z.number()).exactOptional(),
      }),
    )
    .exactOptional(),
});

export class EmbeddingClient {
  constructor(
    private readonly baseUrlProvider: () => string,
    private readonly promptStyleProvider: () => EmbeddingPromptStyle = () => DEFAULT_PROMPT_STYLE,
    private readonly maxTokensProvider: () => number = () => DEFAULT_EMBEDDING_WINDOW,
    private readonly tokenCounterProvider: () => TokenCounter | null = () => null,
  ) {}

  /** Embed indexed content. Documents and queries take different prefixes. */
  async embedDocuments(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    const style = this.promptStyleProvider();
    return this.post(
      texts.map((text) => formatDocument(text, style)),
      signal,
    );
  }

  /** Embed a search query. Must use the same style the index was built with. */
  async embedQuery(text: string, signal?: AbortSignal): Promise<number[]> {
    const style = this.promptStyleProvider();
    const [embedding] = await this.post([formatQuery(text, style)], signal);
    if (!embedding) throw new Error('Embedding response returned no vector.');
    return embedding;
  }

  private async post(inputs: string[], signal?: AbortSignal): Promise<number[][]> {
    signal?.throwIfAborted();
    if (inputs.length === 0) return [];

    // llama.cpp's /v1/embeddings combines every string in the `input` array
    // into one physical batch per slot. In --embeddings + pooling mode the
    // entire batch must fit in --ubatch-size or the server returns HTTP 500
    // "input is too large to process". We therefore split the inputs into
    // sub-batches whose total token count stays under the budget, which
    // mirrors the server's --ubatch-size (pinned to embeddings.n_ctx).
    //
    // The count is EXACT when a TokenCounter is configured (measured via the
    // server's own tokenizer); otherwise it falls back to the byte bound
    // (maxPossibleTokens), a provable upper bound. estimateTokens is no longer
    // used for packing — it undercounts dense content and was the root cause
    // of the recurring 500s.
    const subBatches = await this.splitByTokenBudget(inputs, this.maxTokensProvider(), signal);
    const results: number[][] = [];
    for (const sub of subBatches) {
      signal?.throwIfAborted();
      const vectors = await this.postOne(sub, signal);
      results.push(...vectors);
    }
    return results;
  }

  /** Exact token count of `text`, or the byte bound when no counter is set. */
  private async countTokens(text: string, signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    const counter = this.tokenCounterProvider();
    if (counter) return counter.count(text, signal);
    return maxPossibleTokens(text);
  }

  /**
   * Greedily pack inputs into sub-batches respecting the token budget. A single
   * input that exceeds the window on its own can never fit (no packing helps),
   * so it is a chunker bug / misconfigured window and fails fast with the
   * measured number rather than 500ing at the server.
   */
  private async splitByTokenBudget(
    inputs: string[],
    maxTokens: number,
    signal?: AbortSignal,
  ): Promise<string[][]> {
    if (inputs.length === 0) return [];
    const subBatches: string[][] = [];
    let current: string[] = [];
    let currentCount = 0;

    for (const input of inputs) {
      const count = await this.countTokens(input, signal);
      if (count > maxTokens) {
        throw new Error(
          `Embedding input exceeds the physical batch: ${count} tokens > ${maxTokens}. ` +
            'This is a chunking bug — every chunk must fit the window before it is sent.',
        );
      }
      if (current.length > 0 && currentCount + count > maxTokens) {
        subBatches.push(current);
        current = [];
        currentCount = 0;
      }
      current.push(input);
      currentCount += count;
    }
    if (current.length > 0) subBatches.push(current);
    return subBatches;
  }

  private async postOne(inputs: string[], signal?: AbortSignal): Promise<number[][]> {
    signal?.throwIfAborted();
    const timeoutSignal = AbortSignal.timeout(DEFAULT_EMBEDDING_REQUEST_TIMEOUT_MS);
    const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const response = await fetch(`${this.baseUrlProvider()}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'embedding',
        input: inputs,
      }),
      signal: requestSignal,
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      // Backstop: exact measurement can be defeated by operational skew — the
      // embedding server restarting under a different model mid-build, or a
      // future llama.cpp whose embedding path adds a token /tokenize does not.
      // If the server says the batch is too large, split and retry so the build
      // survives; a single oversized input is a chunker bug and fails loudly.
      if (response.status === 500 && detail.includes('is too large to process')) {
        if (inputs.length > 1) {
          const mid = Math.ceil(inputs.length / 2);
          const left = await this.postOne(inputs.slice(0, mid), signal);
          const right = await this.postOne(inputs.slice(mid), signal);
          return [...left, ...right];
        }
        const parsed = detail.match(/(\d+) tokens.*?batch size: (\d+)/);
        throw new Error(
          `Embedding input exceeds the physical batch: server reports ` +
            `${parsed ? `${parsed[1]} tokens > batch size ${parsed[2]}` : 'input too large'}. ` +
            'This is a chunking bug — every chunk must fit the window before it is sent.',
        );
      }
      // Diagnostics: how many inputs, and the largest by char count.
      const maxChars = Math.max(0, ...inputs.map((i) => i.length));
      throw new Error(
        `Embedding request failed: HTTP ${response.status} ` +
          `(inputs=${inputs.length}, maxChars=${maxChars}, estTokens=${estimateTokens(inputs.join('\n'))})` +
          `${detail ? ` - ${detail}` : ''}`,
      );
    }

    const parsed = embeddingResponseSchema.safeParse(await readResponseJson(response));
    const items = parsed.success ? parsed.data.data : undefined;
    if (!Array.isArray(items)) {
      throw new Error('Embedding response was missing a data array.');
    }

    return items
      .sort((left, right) => (left.index ?? 0) - (right.index ?? 0))
      .map((item) => {
        if (!Array.isArray(item.embedding)) {
          throw new Error('Embedding response item was missing the embedding vector.');
        }
        return item.embedding;
      });
  }
}
