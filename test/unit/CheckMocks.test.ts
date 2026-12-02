import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  analyzeMockCalls,
  checkMockPaths,
  extractMockSpecifiers,
} from '../../scripts/check-mocks.mjs';

/** A virtual test file, so a case can state its own relative paths in the
 * assertions without creating anything on disk. */
const FAKE_TEST = join(process.cwd(), 'fake', 'test', 'unit', 'a.test.ts');

/** An `exists` predicate backed by a list of paths, so each case names exactly
 * which target it wants to exist. Windows separators are normalised both ways. */
const existsSet =
  (paths: string[]) =>
  (candidate: string): boolean =>
    paths.map((p) => p.replace(/\\/g, '/')).includes(candidate.replace(/\\/g, '/'));

/** The target `../../src/thing` from FAKE_TEST resolves to. */
const THING = join(process.cwd(), 'fake', 'src', 'thing.ts');

describe('check-mocks: the relative paths a vi mock call names', () => {
  it('reads a relative path that resolves', () => {
    const calls = analyzeMockCalls("vi.mock('../../src/thing');", FAKE_TEST, existsSet([THING]));

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'mock',
      line: 1,
      specifier: '../../src/thing',
      resolved: true,
    });
  });

  it('reports a path that does not resolve, with the line the path sits on', () => {
    const source = ["import { vi } from 'vitest';", '', "vi.mock('../../src/gone');"].join('\n');
    const calls = analyzeMockCalls(source, FAKE_TEST, existsSet([]));

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      line: 3,
      specifier: '../../src/gone',
      resolved: false,
      resolvedPath: null,
    });
  });

  it('skips bare package names, which Vitest resolves itself', () => {
    const source = [
      "vi.mock('vscode');",
      "vi.mock('node:fs');",
      "vi.mock('@scope/pkg');",
      "vi.doMock('child_process');",
    ].join('\n');

    expect(extractMockSpecifiers(source)).toEqual([]);
    expect(analyzeMockCalls(source, FAKE_TEST, existsSet([]))).toEqual([]);
  });

  it('reads a vi.importActual whose path sits below the method name', () => {
    // The generic's own string literal is not the mocked path: exactly one call
    // must come back, and it must be the argument.
    const source = [
      "const actual = await vi.importActual<",
      "  typeof import('../../src/thing')",
      ">('../../src/thing');",
    ].join('\n');
    const calls = analyzeMockCalls(source, FAKE_TEST, existsSet([THING]));

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'importActual',
      line: 3,
      specifier: '../../src/thing',
      resolved: true,
    });
  });

  it('skips a template literal or any other non-literal argument, instead of crashing', () => {
    const source = [
      'vi.mock(`./thing`);',
      'vi.mock(path);',
      'vi.mock();',
      'vi.mock(import.meta.url);',
      'vi.mock(`./${name}`);',
    ].join('\n');

    expect(extractMockSpecifiers(source)).toEqual([]);
    expect(analyzeMockCalls(source, FAKE_TEST, existsSet([]))).toEqual([]);
  });

  it('reads doMock and importMock too, and ignores vi.mocked and a fake object', () => {
    const source = [
      "vi.doMock('../../src/thing');",
      "const m = await vi.importMock('../../src/thing');",
      "vi.mocked(fn).mockReturnValue(1);",
      "fake.mock('../../src/thing');",
    ].join('\n');
    const calls = extractMockSpecifiers(source);

    expect(calls.map((call) => call.method)).toEqual(['doMock', 'importMock']);
  });

  it('accepts a directory mock that resolves to its index.ts', () => {
    const dir = join(process.cwd(), 'fake', 'src', 'group', 'index.ts');
    const calls = analyzeMockCalls("vi.mock('../../src/group');", FAKE_TEST, existsSet([dir]));

    expect(calls[0]).toMatchObject({ resolved: true, resolvedPath: dir });
  });
});

describe('check-mocks over a real folder', () => {
  it('walks every .ts file and reports the stale path with its file and line', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-check-mocks-'));
    try {
      mkdirSync(join(root, 'src'), { recursive: true });
      mkdirSync(join(root, 'test', 'nested'), { recursive: true });
      writeFileSync(join(root, 'src', 'thing.ts'), 'export const thing = 1;\n');
      writeFileSync(
        join(root, 'test', 'nested', 'good.test.ts'),
        "vi.mock('vscode');\nvi.mock('../../src/thing');\n",
      );
      writeFileSync(
        join(root, 'test', 'nested', 'stale.test.ts'),
        "import { vi } from 'vitest';\n\nvi.mock('../../src/gone');\n",
      );

      const { checked, failures } = checkMockPaths(root);

      expect(checked).toBe(2);
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({
        file: join(root, 'test', 'nested', 'stale.test.ts'),
        line: 3,
        specifier: '../../src/gone',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
