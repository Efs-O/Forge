/** EmbeddingGemma requires task prefixes; gate them by model-specific style.
 * Document and query prefixes must match, so the index records its style.
 */
export type EmbeddingPromptStyle = 'gemma' | 'none';

export const DEFAULT_PROMPT_STYLE: EmbeddingPromptStyle = 'none';

/** Prefix for indexed content. Forge has no per-chunk titles, hence `none`. */
export function formatDocument(text: string, style: EmbeddingPromptStyle): string {
  return style === 'gemma' ? `title: none | text: ${text}` : text;
}

/** Prefix for search queries. Uses the code-retrieval task; Forge indexes code. */
export function formatQuery(text: string, style: EmbeddingPromptStyle): string {
  return style === 'gemma' ? `task: code retrieval | query: ${text}` : text;
}
