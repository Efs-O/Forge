import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  openTextDocument: vi.fn(),
  executeCommand: vi.fn(),
  primeSymbolAtPosition: vi.fn(),
  describePosition: vi.fn(),
  remainingSymbolFiles: vi.fn(),
  applyAndSaveWorkspaceEdit: vi.fn(),
}));

vi.mock('vscode', () => ({
  Position: class Position {
    constructor(
      readonly line: number,
      readonly character: number,
    ) {}
  },
  Uri: {
    file: (fsPath: string) => ({ fsPath, scheme: 'file' }),
  },
  workspace: {
    openTextDocument: mocks.openTextDocument,
    asRelativePath: (uri: { fsPath: string }) => uri.fsPath.replace('N:/workspace/', ''),
  },
  commands: { executeCommand: mocks.executeCommand },
}));

vi.mock('../../src/util/WorkspacePaths', () => ({
  resolveWorkspaceUri: (file: string) => ({ fsPath: `N:/workspace/${file}`, scheme: 'file' }),
  resolveRealWorkspacePath: async (file: string) => `N:/workspace/${file}`,
}));

vi.mock('../../src/tools/symbolSearch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/tools/symbolSearch')>();
  return {
    isLanguageKeyword: actual.isLanguageKeyword,
    describePosition: mocks.describePosition,
    primeSymbolAtPosition: mocks.primeSymbolAtPosition,
    remainingSymbolFiles: mocks.remainingSymbolFiles,
  };
});

vi.mock('../../src/tools/workspaceEditApply', () => ({
  applyAndSaveWorkspaceEdit: mocks.applyAndSaveWorkspaceEdit,
}));

vi.mock('../../src/approval/approvalKeyGrammar', () => ({ commonFolderOf: vi.fn() }));
vi.mock('../../src/tools/trashRefusal', () => ({
  diagnoseTrashRefusal: vi.fn(),
  forgetTrashRefusal: vi.fn(),
  rememberTrashRefusal: vi.fn(),
}));

import {
  makeFindImplementationsTool,
  makeFindReferencesTool,
  makeGetHoverTool,
  makeGoToDefinitionTool,
} from '../../src/tools/lspPositionTools';
import { makeRenameSymbolTool } from '../../src/tools/fileEditTools';

const baseArgs = { path: 'src/math.ts', line: 0, character: 12 };
const loading = '```typescript\n(loading...) function sumPricesR1(items: number[]): number\n```';

describe('language-server readiness reporting', () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    mocks.openTextDocument.mockImplementation(async (uri: unknown) => ({ uri }));
    mocks.primeSymbolAtPosition.mockResolvedValue({ name: 'sumPricesR1', files: [] });
    mocks.describePosition.mockImplementation(async (_uri, position, displayPath) => ({
      word: 'sumPricesR1',
      lineText: 'export function sumPricesR1(items: number[]): number {',
      label: `${displayPath} line ${position.line} character ${position.character} (zero-based)`,
      lineCount: 42,
    }));
    mocks.remainingSymbolFiles.mockResolvedValue([]);
    mocks.applyAndSaveWorkspaceEdit.mockResolvedValue(undefined);
    mocks.executeCommand.mockResolvedValue(undefined);
  });

  it.each([makeGoToDefinitionTool, makeFindImplementationsTool])(
    'primes workspace files before %s asks its provider',
    async (factory) => {
      const order: string[] = [];
      mocks.primeSymbolAtPosition.mockImplementation(async () => {
        order.push('prime');
        return { name: 'sumPricesR1', files: [] };
      });
      mocks.executeCommand.mockImplementation(async () => {
        order.push('provider');
        return undefined;
      });
      await factory().handler(baseArgs);
      expect(order).toEqual(['prime', 'provider']);
    },
  );

  it('primes the identifier after whitespace for references at character 15', async () => {
    const { primeSymbolAtPosition } = await vi.importActual<
      typeof import('../../src/tools/symbolSearch')
    >('../../src/tools/symbolSearch');
    const text = 'export function sumPricesR1(items: number[]): number {';
    const rangeAt = (character: number) => {
      const words = [...text.matchAll(/[\p{L}\p{N}_$]+/gu)];
      const word = words.find((match) => {
        const start = match.index ?? 0;
        return start <= character && character < start + match[0].length;
      });
      if (!word) return undefined;
      const start = word.index ?? 0;
      return { start: { character: start }, end: { character: start + word[0].length } };
    };
    mocks.openTextDocument.mockResolvedValue({
      lineAt: () => ({ text }),
      getWordRangeAtPosition: (position: { character: number }) => rangeAt(position.character),
      getText: (range: { start: { character: number }; end: { character: number } }) =>
        text.slice(range.start.character, range.end.character),
    });
    const search = vi.fn(async () => []);
    mocks.primeSymbolAtPosition.mockImplementation((uri, position) =>
      primeSymbolAtPosition(uri as never, position as never, search),
    );

    await makeFindReferencesTool().handler({ path: 'src/math.ts', line: 0, character: 15 });

    expect(search).toHaveBeenCalledExactlyOnceWith('sumPricesR1');
  });

  it('omits the text-search note when references already has results, and caps it when empty', async () => {
    mocks.primeSymbolAtPosition.mockResolvedValue({
      name: 'sumPricesR1',
      files: [
        'N:/workspace/scratch/a.ts',
        'N:/workspace/scratch/b.ts',
        'N:/workspace/scratch/c.ts',
        'N:/workspace/scratch/d.ts',
        'N:/workspace/scratch/e.ts',
        'N:/workspace/scratch/f.ts',
        'N:/workspace/scratch/g.ts',
      ],
    });
    mocks.executeCommand.mockResolvedValue([
      { uri: { fsPath: 'N:/workspace/scratch/a.ts' }, range: { start: { line: 1, character: 2 } } },
    ]);
    await expect(makeFindReferencesTool().handler(baseArgs)).resolves.toBe(
      'scratch/a.ts:1:2\n\nPositions are zero-based line:character, the same as the line and character inputs.',
    );

    mocks.executeCommand.mockResolvedValue(undefined);
    await expect(makeFindReferencesTool().handler(baseArgs)).resolves.toBe(
      'No references found for `sumPricesR1` at src/math.ts line 0 character 12 (zero-based). That line reads: `export function sumPricesR1(items: number[]): number {`. If `sumPricesR1` is not the symbol you meant (for example a word in a comment or a string), point line and character at the symbol\'s name.\n\nNote: a text search also finds `sumPricesR1` in 7 file(s) the language server did not report: scratch/a.ts, scratch/b.ts, scratch/c.ts, scratch/d.ts, scratch/e.ts, and 2 more. To list all matching files or narrow the scope, call `grep_search({ query: "\\\\bsumPricesR1\\\\b", output: "files", include: "**/*" })`.',
    );
  });

  it('resolves declaration modifier/keyword positions to the symbol name and refuses non-declaration keywords without text search', async () => {
    const resolvedPos = new (await import('vscode')).Position(5, 16);
    mocks.describePosition.mockResolvedValueOnce({
      word: 'async',
      lineText: '  private async buildChunksForPaths(paths: string[]) {',
      label: 'src/IndexManager.ts line 5 character 10 (zero-based)',
      lineCount: 20,
    });
    mocks.executeCommand
      .mockResolvedValueOnce([
        {
          name: 'buildChunksForPaths',
          range: { start: { line: 5, character: 2 }, end: { line: 10, character: 3 } },
          selectionRange: { start: resolvedPos, end: { line: 5, character: 35 } },
          children: [],
        },
      ])
      .mockResolvedValueOnce([
        {
          uri: { fsPath: 'N:/workspace/src/caller.ts' },
          range: { start: { line: 3, character: 4 } },
        },
      ]);

    const resolved = await makeFindReferencesTool().handler({
      path: 'src/IndexManager.ts',
      line: 5,
      character: 10,
    });
    expect(resolved).toBe(
      'src/caller.ts:3:4\n\nPositions are zero-based line:character, the same as the line and character inputs.',
    );
    expect(mocks.primeSymbolAtPosition).toHaveBeenCalledWith(expect.anything(), resolvedPos);

    mocks.primeSymbolAtPosition.mockClear();
    mocks.describePosition.mockResolvedValueOnce({
      word: 'return',
      lineText: '    return [];',
      label: 'src/IndexManager.ts line 8 character 4 (zero-based)',
      lineCount: 20,
    });
    mocks.executeCommand.mockResolvedValueOnce([]);
    const refused = await makeFindReferencesTool().handler({
      path: 'src/IndexManager.ts',
      line: 8,
      character: 4,
    });
    expect(refused).toContain("point line and character at the symbol's name");
    expect(refused).not.toContain('a text search also finds');
    expect(mocks.primeSymbolAtPosition).not.toHaveBeenCalled();
  });

  it('picks the outer class symbol rather than a one-line child field when cursor is on class', async () => {
    const { Position } = await import('vscode');
    const classPos = new Position(0, 6);
    const fieldPos = new Position(0, 12);
    mocks.describePosition.mockResolvedValueOnce({
      word: 'class',
      lineText: 'class Box { size = 1; }',
      label: 'src/Box.ts line 0 character 0 (zero-based)',
      lineCount: 1,
    });
    mocks.executeCommand
      .mockResolvedValueOnce([
        {
          name: 'Box',
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 23 } },
          selectionRange: { start: classPos, end: { line: 0, character: 9 } },
          children: [
            {
              name: 'size',
              range: { start: { line: 0, character: 12 }, end: { line: 0, character: 21 } },
              selectionRange: { start: fieldPos, end: { line: 0, character: 16 } },
              children: [],
            },
          ],
        },
      ])
      .mockResolvedValueOnce([
        {
          uri: { fsPath: 'N:/workspace/src/main.ts' },
          range: { start: { line: 2, character: 10 } },
        },
      ]);

    const answer = await makeFindReferencesTool().handler({
      path: 'src/Box.ts',
      line: 0,
      character: 0,
    });
    expect(answer).toBe(
      'src/main.ts:2:10\n\nPositions are zero-based line:character, the same as the line and character inputs.',
    );
    expect(mocks.primeSymbolAtPosition).toHaveBeenCalledWith(expect.anything(), classPos);
  });

  it('resolves a keyword inside one overload to that overload, not the enclosing class', async () => {
    const { Position } = await import('vscode');
    const firstOverload = new Position(2, 9);
    const secondOverload = new Position(3, 9);
    mocks.describePosition.mockResolvedValueOnce({
      word: 'public',
      lineText: '  public load(id: number): Item;',
      label: 'src/Store.ts line 3 character 2 (zero-based)',
      lineCount: 6,
    });
    const overload = (line: number, selection: InstanceType<typeof Position>) => ({
      name: 'load',
      range: { start: { line, character: 2 }, end: { line, character: 31 } },
      selectionRange: { start: selection, end: { line, character: 13 } },
      children: [],
    });
    mocks.executeCommand
      .mockResolvedValueOnce([
        {
          name: 'Store',
          range: { start: { line: 1, character: 0 }, end: { line: 5, character: 1 } },
          selectionRange: { start: new Position(1, 6), end: { line: 1, character: 11 } },
          children: [overload(2, firstOverload), overload(3, secondOverload)],
        },
      ])
      .mockResolvedValueOnce([
        {
          uri: { fsPath: 'N:/workspace/src/main.ts' },
          range: { start: { line: 4, character: 8 } },
        },
      ]);

    await makeFindReferencesTool().handler({ path: 'src/Store.ts', line: 3, character: 2 });
    expect(mocks.primeSymbolAtPosition).toHaveBeenCalledWith(expect.anything(), secondOverload);
  });

  it('does not flood references on a parameter name when the language server returns results', async () => {
    mocks.describePosition.mockResolvedValueOnce({
      word: 'paths',
      lineText: '  private async buildChunksForPaths(paths: string[]) {',
      label: 'src/IndexManager.ts line 5 character 36 (zero-based)',
      lineCount: 20,
    });
    mocks.primeSymbolAtPosition.mockResolvedValueOnce({
      name: 'paths',
      files: Array.from({ length: 543 }, (_, i) => `N:/workspace/src/f${i}.ts`),
    });
    mocks.executeCommand.mockResolvedValueOnce([
      {
        uri: { fsPath: 'N:/workspace/src/IndexManager.ts' },
        range: { start: { line: 5, character: 36 } },
      },
      {
        uri: { fsPath: 'N:/workspace/src/IndexManager.ts' },
        range: { start: { line: 6, character: 12 } },
      },
    ]);

    const answer = await makeFindReferencesTool().handler({
      path: 'src/IndexManager.ts',
      line: 5,
      character: 36,
    });
    expect(answer).toBe(
      'src/IndexManager.ts:5:36\nsrc/IndexManager.ts:6:12\n\nPositions are zero-based line:character, the same as the line and character inputs.',
    );
    expect(answer).not.toContain('a text search also finds');
  });

  it('returns the clean hover answer when the loading marker clears on retry', async () => {
    vi.useFakeTimers();
    mocks.executeCommand
      .mockResolvedValueOnce([{ contents: [loading] }])
      .mockResolvedValueOnce([
        { contents: ['```typescript\nfunction sumPricesR1(items: number[]): number\n```'] },
      ]);
    const answer = makeGetHoverTool().handler(baseArgs);
    await vi.advanceTimersByTimeAsync(250);
    await expect(answer).resolves.toBe(
      '```typescript\nfunction sumPricesR1(items: number[]): number\n```',
    );
    expect(mocks.executeCommand).toHaveBeenCalledTimes(2);
  });

  it('adds the exact note when hover remains in the loading state', async () => {
    vi.useFakeTimers();
    mocks.executeCommand.mockResolvedValue([{ contents: [loading] }]);
    const answer = makeGetHoverTool().handler(baseArgs);
    await vi.advanceTimersByTimeAsync(7750);
    await expect(answer).resolves.toBe(
      `${loading}\n\nNote: \`(loading...)\` means the language server has not finished loading this project, so this answer may lack types. Ask again in a few seconds.`,
    );
    expect(mocks.executeCommand).toHaveBeenCalledTimes(6);
  });

  it('rejects the loading hover retry loop when the turn is aborted', async () => {
    // No fake timers to advance: Stop aborts while the first provider call is
    // running, and an already-aborted signal makes the next sleep reject at once,
    // so the loop never schedules a retry.
    const controller = new AbortController();
    mocks.executeCommand.mockImplementation(async () => {
      controller.abort();
      return [{ contents: [loading] }];
    });

    const failure = await makeGetHoverTool()
      .handler(baseArgs, { beforeMutate: () => undefined, abortSignal: controller.signal })
      .then(
        () => undefined,
        (caught: unknown) => caught as { message: string },
      );

    expect(failure?.message).toContain('aborted');
    // Stopped at the first sleep: the 500/1000/2000/4000 ms retries never ran.
    expect(mocks.executeCommand).toHaveBeenCalledTimes(1);
  });

  it('returns a rename result without a note when no old-name text remains', async () => {
    mocks.openTextDocument.mockResolvedValue({ uri: { fsPath: 'N:/workspace/src/math.ts' } });
    mocks.executeCommand.mockResolvedValue({ entries: () => [] });
    mocks.primeSymbolAtPosition.mockResolvedValue({ name: 'sumPricesR1', files: [] });
    mocks.remainingSymbolFiles.mockResolvedValue([]);
    await expect(
      makeRenameSymbolTool().handler(
        { ...baseArgs, new_name: 'sumPricesNew' },
        { beforeMutate: vi.fn() },
      ),
    ).resolves.toBe('Renamed to sumPricesNew');
  });

  it('adds the exact post-rename note for remaining old-name text', async () => {
    mocks.openTextDocument.mockResolvedValue({ uri: { fsPath: 'N:/workspace/src/math.ts' } });
    mocks.executeCommand.mockResolvedValue({ entries: () => [] });
    mocks.primeSymbolAtPosition.mockResolvedValue({ name: 'sumPricesR1', files: [] });
    mocks.remainingSymbolFiles.mockResolvedValue([
      'N:/workspace/scratch/a.ts',
      'N:/workspace/scratch/z.ts',
    ]);
    await expect(
      makeRenameSymbolTool().handler(
        { ...baseArgs, new_name: 'sumPricesNew' },
        { beforeMutate: vi.fn() },
      ),
    ).resolves.toBe(
      'Renamed to sumPricesNew\n\nNote: a text search still finds `sumPricesR1` in 2 file(s) after the rename: scratch/a.ts, scratch/z.ts. Check them with the shell (rg); they may be comments or strings, or files the language server had not loaded.',
    );
  });
});
