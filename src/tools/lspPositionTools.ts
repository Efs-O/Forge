/**
 * The four `code_intel` operations that answer about a position: hover,
 * definition, references, implementations. Each one is the same shape — resolve
 * the path, make sure the language service has actually parsed the file,
 * describe the word at `line`:`character`, bail with `noSymbolMessage` when
 * there is no word there, then ask exactly one provider about it.
 *
 * Shared positional lookup behavior for code-intel operations.
 * (`docs/plans/LSP_TOOLS_SPLIT_PLAN.md`, Seam 2). The hover loading retry and
 * the references text-search gap note live here with the one handler each of
 * them prints, so the whole behaviour is read next to the answer it hedges.
 */
import * as vscode from 'vscode';
import type { RegisteredTool } from './ToolRegistry';
import { sleepOrThrow } from '../util/abortableSleep';
import { describePosition, isLanguageKeyword, primeSymbolAtPosition } from './symbolSearch';
import { formatLocationResults, noSymbolMessage } from './lspFormat';
import { openForAnalysis } from './lspTools';
import { numberArg, stringArg } from './toolArgs';

function noProviderAnswer(
  kind: 'references' | 'definition' | 'implementations' | 'hover information',
  description: Awaited<ReturnType<typeof describePosition>>,
): string {
  return `No ${kind} found for \`${description.word}\` at ${description.label}. That line reads: \`${description.lineText}\`. If \`${description.word}\` is not the symbol you meant (for example a word in a comment or a string), point line and character at the symbol's name.`;
}

function missingTextSearchFiles(
  result: readonly (vscode.Location | vscode.LocationLink)[] | undefined,
  searched: readonly string[],
): string[] {
  const reported = new Set(
    (result ?? []).map((location) => {
      const uri = 'targetUri' in location ? location.targetUri : location.uri;
      return pathKey(vscode.workspace.asRelativePath(uri));
    }),
  );
  return searched
    .map((file) => vscode.workspace.asRelativePath(vscode.Uri.file(file)).replace(/\\/gu, '/'))
    .filter((file) => !reported.has(pathKey(file)))
    .sort();
}

function pathKey(value: string): string {
  return value.replace(/\\/gu, '/').toLowerCase();
}

const MAX_TEXT_NOTE_FILES = 5;

function referencesTextNote(name: string, missing: readonly string[]): string {
  if (!missing.length) return '';
  const shown = missing.slice(0, MAX_TEXT_NOTE_FILES).join(', ');
  const extra =
    missing.length > MAX_TEXT_NOTE_FILES
      ? `, and ${missing.length - MAX_TEXT_NOTE_FILES} more`
      : '';
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const grepCall = `grep_search({ query: "\\\\b${escaped}\\\\b", output: "files", include: "**/*" })`;
  return `\n\nNote: a text search also finds \`${name}\` in ${missing.length} file(s) the language server did not report: ${shown}${extra}. To list all matching files or narrow the scope, call \`${grepCall}\`.`;
}

function positionAtOrAfter(a: vscode.Position, b: vscode.Position): boolean {
  return a.line > b.line || (a.line === b.line && a.character >= b.character);
}

function rangeContains(range: vscode.Range | undefined, position: vscode.Position): boolean {
  if (!range) return false;
  return positionAtOrAfter(position, range.start) && positionAtOrAfter(range.end, position);
}

function findContainingSymbol(
  symbols: readonly vscode.DocumentSymbol[],
  position: vscode.Position,
): vscode.DocumentSymbol | undefined {
  for (const symbol of symbols) {
    if (symbol.children?.length) {
      const child = findContainingSymbol(symbol.children, position);
      if (child) return child;
    }
    if (rangeContains(symbol.range, position)) return symbol;
  }
  return undefined;
}

function findNearestSymbolOnLine(
  symbols: readonly vscode.DocumentSymbol[],
  position: vscode.Position,
): vscode.DocumentSymbol | undefined {
  let bestAfter: vscode.DocumentSymbol | undefined;
  let bestAny: vscode.DocumentSymbol | undefined;
  const consider = (symbol: vscode.DocumentSymbol): void => {
    const start = symbol.selectionRange?.start ?? symbol.range?.start;
    if (start?.line === position.line || symbol.range?.start.line === position.line) {
      if (!bestAny) bestAny = symbol;
      if (
        start &&
        start.line === position.line &&
        start.character >= position.character &&
        (!bestAfter || start.character < (bestAfter.selectionRange?.start.character ?? Infinity))
      ) {
        bestAfter = symbol;
      }
    }
    if (symbol.children?.length) {
      for (const child of symbol.children) consider(child);
    }
  };
  for (const symbol of symbols) consider(symbol);
  return bestAfter ?? bestAny;
}

function findSymbolAtPosition(
  symbols: readonly vscode.DocumentSymbol[],
  position: vscode.Position,
): vscode.DocumentSymbol | undefined {
  return findContainingSymbol(symbols, position) ?? findNearestSymbolOnLine(symbols, position);
}

async function resolveDeclarationPosition(
  uri: vscode.Uri,
  position: vscode.Position,
): Promise<vscode.Position | undefined> {
  const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[] | undefined>(
    'vscode.executeDocumentSymbolProvider',
    uri,
  );
  if (!symbols?.length) return undefined;
  return findSymbolAtPosition(symbols, position)?.selectionRange.start;
}

const HOVER_LOADING_NOTE =
  '\n\nNote: `(loading...)` means the language server has not finished loading this project, so this answer may lack types. Ask again in a few seconds.';

function hoverText(result: vscode.Hover[] | undefined): string {
  if (!result?.length) return '';
  const parts: string[] = [];
  for (const hover of result) {
    for (const content of hover.contents) {
      if (typeof content === 'string') parts.push(content);
      else if ('value' in content) parts.push(content.value);
    }
  }
  return parts.join('\n\n');
}

async function hoverWithLoadingRetry(
  uri: vscode.Uri,
  position: vscode.Position,
  signal?: AbortSignal,
): Promise<string> {
  const ask = async (): Promise<string> =>
    hoverText(
      await vscode.commands.executeCommand<vscode.Hover[] | undefined>(
        'vscode.executeHoverProvider',
        uri,
        position,
      ),
    );
  let answer = await ask();
  for (const delay of [250, 500, 1000, 2000, 4000]) {
    if (!answer.includes('(loading...)')) return answer;
    // `sleepOrThrow` rejects on abort, so Stop ends the retry loop instead of
    // leaving up to 7.75 s of loading retries running after the turn is over.
    await sleepOrThrow(delay, signal, () => new Error('hover retry aborted by Stop'));
    answer = await ask();
  }
  return answer.includes('(loading...)') ? `${answer}${HOVER_LOADING_NOTE}` : answer;
}

// ── Hover handler ──────────────────────────────────────────────────────────────

export function makeGetHoverTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: '__code_intel_get_hover',
        description: 'Get hover information (type info, docs) at a specific position in a file.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'File path (absolute or workspace-relative).' },
            line: { type: 'integer', description: 'Zero-based line number.' },
            character: { type: 'integer', description: 'Zero-based character offset.' },
          },
          required: ['path', 'line', 'character'],
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    handler: async (args, context) => {
      const displayPath = stringArg(args, 'path', 'code_intel');
      const uri = await openForAnalysis(displayPath);
      const position = new vscode.Position(
        numberArg(args, 'line', 'code_intel'),
        numberArg(args, 'character', 'code_intel'),
      );
      const description = await describePosition(uri, position, displayPath);
      if (!description.word) return noSymbolMessage(description, position);
      const answer = await hoverWithLoadingRetry(uri, position, context?.abortSignal);
      return answer || noProviderAnswer('hover information', description);
    },
  };
}

// ── Definition handler ─────────────────────────────────────────────────────────

export function makeGoToDefinitionTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: '__code_intel_go_to_definition',
        description: 'Find the definition location(s) of the symbol at the given position.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'File path (absolute or workspace-relative).' },
            line: { type: 'integer', description: 'Zero-based line number.' },
            character: { type: 'integer', description: 'Zero-based character offset.' },
          },
          required: ['path', 'line', 'character'],
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    handler: async (args) => {
      const displayPath = stringArg(args, 'path', 'code_intel');
      const uri = await openForAnalysis(displayPath);
      const position = new vscode.Position(
        numberArg(args, 'line', 'code_intel'),
        numberArg(args, 'character', 'code_intel'),
      );
      const description = await describePosition(uri, position, displayPath);
      if (!description.word) return noSymbolMessage(description, position);
      await primeSymbolAtPosition(uri, position);
      const result = await vscode.commands.executeCommand<
        Array<vscode.Location | vscode.LocationLink> | undefined
      >('vscode.executeDefinitionProvider', uri, position);
      if (!result?.length) return noProviderAnswer('definition', description);
      return formatLocationResults(result);
    },
  };
}

// ── References handler ─────────────────────────────────────────────────────────

export function makeFindReferencesTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: '__code_intel_find_references',
        description: 'Find all references to the symbol at the given position (max 50).',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'File path (absolute or workspace-relative).' },
            line: { type: 'integer', description: 'Zero-based line number.' },
            character: { type: 'integer', description: 'Zero-based character offset.' },
          },
          required: ['path', 'line', 'character'],
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    handler: async (args) => {
      const displayPath = stringArg(args, 'path', 'code_intel');
      const uri = await openForAnalysis(displayPath);
      const position = new vscode.Position(
        numberArg(args, 'line', 'code_intel'),
        numberArg(args, 'character', 'code_intel'),
      );
      const description = await describePosition(uri, position, displayPath);
      if (!description.word) return noSymbolMessage(description, position);
      let targetPosition = position;
      if (isLanguageKeyword(description.word)) {
        const resolved = await resolveDeclarationPosition(uri, position);
        if (!resolved) return noProviderAnswer('references', description);
        targetPosition = resolved;
      }
      const primed = await primeSymbolAtPosition(uri, targetPosition);
      const result = await vscode.commands.executeCommand<vscode.Location[] | undefined>(
        'vscode.executeReferenceProvider',
        uri,
        targetPosition,
      );
      if (result?.length) {
        return formatLocationResults(result.slice(0, 50));
      }
      return (
        noProviderAnswer('references', description) +
        referencesTextNote(primed.name ?? '', missingTextSearchFiles(result, primed.files))
      );
    },
  };
}

// ── Implementations handler ────────────────────────────────────────────────────

/**
 * "Who implements this?" — the question the `references` operation answers badly.
 *
 * On an interface or abstract method, references returns every call site mixed
 * in with the implementations, and the implementations are usually the few
 * rows the reader wanted. The implementation provider returns only those.
 *
 * Like the definition provider, this one may answer with LocationLink[] rather
 * than the Location[] its type claims, so it goes through formatLocationResults.
 */
export function makeFindImplementationsTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: '__code_intel_find_implementations',
        description:
          'Find the implementations of the interface, abstract class, or abstract method at the ' +
          'given position (max 50). Prefer this over the references operation when you want the ' +
          'concrete types implementing something rather than every call site.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'File path (absolute or workspace-relative).' },
            line: { type: 'integer', description: 'Zero-based line number.' },
            character: { type: 'integer', description: 'Zero-based character offset.' },
          },
          required: ['path', 'line', 'character'],
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    handler: async (args) => {
      const displayPath = stringArg(args, 'path', 'code_intel');
      const uri = await openForAnalysis(displayPath);
      const position = new vscode.Position(
        numberArg(args, 'line', 'code_intel'),
        numberArg(args, 'character', 'code_intel'),
      );
      const description = await describePosition(uri, position, displayPath);
      if (!description.word) return noSymbolMessage(description, position);
      await primeSymbolAtPosition(uri, position);
      const result = await vscode.commands.executeCommand<
        Array<vscode.Location | vscode.LocationLink> | undefined
      >('vscode.executeImplementationProvider', uri, position);
      if (!result?.length) return noProviderAnswer('implementations', description);
      return formatLocationResults(result.slice(0, 50));
    },
  };
}
