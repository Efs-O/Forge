import type { RegisteredTool } from './ToolRegistry';
import type { IndexManager } from '../search/IndexManager';

export function makeSearchCodebaseTool(indexManager: IndexManager): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'search_codebase',
        description:
          'Search the indexed workspace semantically and return the most relevant code snippets.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Natural-language or code query to search for.' },
            top_k: {
              type: 'integer',
              minimum: 1,
              maximum: 20,
              description: 'Maximum number of results to return. Defaults to 5.',
            },
            scope_glob: {
              type: 'string',
              description: 'Optional file glob to narrow the search scope.',
            },
          },
          required: ['query'],
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    /** Offered only while embeddings are enabled: on a machine with no
     *  `embeddings` block the handler can only refuse, and a laptop test wasted
     *  a call finding that out. `load_tool_group` still names it under
     *  "Not set up in this window". */
    advertise: () => indexManager.isEnabled(),
    approval: () => indexManager.startApproval(),
    handler: async (args, context) => {
      const query = args['query'];
      if (typeof query !== 'string' || query.trim().length === 0) {
        throw new Error('search_codebase: query must be a non-empty string.');
      }
      const topK = typeof args['top_k'] === 'number' ? args['top_k'] : 5;
      const scopeGlob = typeof args['scope_glob'] === 'string' ? args['scope_glob'] : undefined;
      const outcome = await indexManager.searchWithStatus(
        query,
        topK,
        scopeGlob,
        context?.abortSignal ? { signal: context.abortSignal } : undefined,
      );
      if (outcome.status === 'indexing') {
        if (outcome.error) {
          return (
            `${outcome.reason} Background reindex failed: ${outcome.error} ` +
            'Run /reindex or "Forge: Reindex Codebase Search Index" after resolving the issue, ' +
            'or use grep_search or find_files for now.'
          );
        }
        const progressNote = outcome.progress
          ? ` (${outcome.progress.completedFiles}/${outcome.progress.totalFiles} files)`
          : '';
        const indexStatus = outcome.startedBackground
          ? 'A background reindex has been started.'
          : outcome.autoIndexEnabled
            ? `A background reindex is already running${progressNote}.`
            : 'Run /reindex or "Forge: Reindex Codebase Search Index" to build the index.';
        return (
          `${outcome.reason} ${indexStatus} ` +
          'Use grep_search or find_files for now instead of waiting on semantic search.'
        );
      }
      const hits = outcome.hits;
      if (hits.length === 0) {
        return `No semantic matches found for "${query}".`;
      }
      return hits
        .map((hit, index) => {
          const score = hit.score.toFixed(3);
          const header = `${index + 1}. ${hit.path}:${hit.startLine}-${hit.endLine} (score ${score})`;
          const symbol = hit.symbolName ? `Symbol: ${hit.symbolName}\n` : '';
          return `${header}\n${symbol}${hit.snippet.trim()}`;
        })
        .join('\n\n');
    },
  };
}
