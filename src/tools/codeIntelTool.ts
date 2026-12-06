import type { RegisteredTool } from './ToolRegistry';
import { makeGetDiagnosticsTool } from './lspDiagnosticsTools';
import { makeGetDocumentSymbolsTool, makeGetWorkspaceSymbolsTool } from './lspTools';
import {
  makeFindImplementationsTool,
  makeFindReferencesTool,
  makeGetHoverTool,
  makeGoToDefinitionTool,
} from './lspPositionTools';
import { getCodeActions } from './codeActionTools';

type Operation =
  | 'diagnostics'
  | 'document_symbols'
  | 'workspace_symbols'
  | 'hover'
  | 'definition'
  | 'references'
  | 'implementations'
  | 'code_actions';

const handlers: Record<Operation, RegisteredTool['handler']> = {
  diagnostics: makeGetDiagnosticsTool().handler,
  document_symbols: makeGetDocumentSymbolsTool().handler,
  workspace_symbols: makeGetWorkspaceSymbolsTool().handler,
  hover: makeGetHoverTool().handler,
  definition: makeGoToDefinitionTool().handler,
  references: makeFindReferencesTool().handler,
  implementations: makeFindImplementationsTool().handler,
  code_actions: async (args) => getCodeActions(args),
};

function validateRequired(operation: Operation, args: Record<string, unknown>): void {
  const required =
    operation === 'document_symbols'
      ? ['path']
      : operation === 'workspace_symbols'
        ? ['query']
        : ['hover', 'definition', 'references', 'implementations', 'code_actions'].includes(
              operation,
            )
          ? ['path', 'line', 'character']
          : [];
  const missing = required.filter((key) => args[key] === undefined || args[key] === null);
  if (!missing.length) return;
  const params =
    missing.length === 2 && missing[0] === 'line' && missing[1] === 'character'
      ? 'line and character'
      : missing.join(', ');
  throw new Error(`code_intel operation "${operation}" needs ${params}`);
}

function isOperation(op: unknown): op is Operation {
  return typeof op === 'string' && Object.hasOwn(handlers, op);
}

export function makeCodeIntelTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'code_intel',
        description: [
          'Run one VS Code language service operation.',
          'diagnostics: Get language diagnostics. Without a path, reports only files open in the editor; with a path, checks that file even when closed. (needs: path?)',
          'document_symbols: List all symbols (functions, classes, variables, etc.) in a file as an indented tree. (needs: path)',
          'workspace_symbols: Search for symbols by name across the entire workspace. (needs: query)',
          'hover: Get hover information (type info, docs) at a specific position in a file. (needs: path, line, character)',
          'definition: Find the definition location(s) of the symbol at the given position. (needs: path, line, character)',
          'references: Find all references to the symbol at the given position (max 50). (needs: path, line, character)',
          'implementations: Find the implementations of the interface, abstract class, or abstract method at the given position (max 50). Prefer this over the references operation when you want the concrete types implementing something rather than every call site. (needs: path, line, character)',
          'code_actions: List available code actions at a zero-based position in a file. (needs: path, line, character)',
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            operation: {
              type: 'string',
              enum: [
                'diagnostics',
                'document_symbols',
                'workspace_symbols',
                'hover',
                'definition',
                'references',
                'implementations',
                'code_actions',
              ],
              description: 'Code intelligence operation.',
            },
            path: {
              type: 'string',
              description:
                'diagnostics: File path (absolute or workspace-relative). Omit to report only files open in the editor; a path checks that file even when closed. Other operations: File path (absolute or workspace-relative). Relative paths resolve against the first workspace folder; the repo may be nested inside it.',
            },
            line: {
              type: 'integer',
              minimum: 0,
              description: 'Zero-based line number (the first line of the file is 0).',
            },
            character: { type: 'integer', minimum: 0, description: 'Zero-based character offset.' },
            query: { type: 'string', description: 'Symbol name query.' },
          },
          required: ['operation'],
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    handler: async (args, context) => {
      const operation = args['operation'];
      if (!isOperation(operation)) {
        throw new Error(`code_intel: unknown operation "${String(operation)}".`);
      }
      validateRequired(operation, args);
      return handlers[operation](args, context);
    },
  };
}
