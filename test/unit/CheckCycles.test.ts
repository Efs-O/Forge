import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildRuntimeImportGraphs,
  extractDynamicRelativeImports,
  extractRuntimeRelativeImports,
  findForbiddenEdges,
  findRuntimeCycles,
} from '../../scripts/check-cycles.mjs';

const tempDirs: string[] = [];

function createFixtureDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-check-cycles-'));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content, 'utf8');
  }
  return dir;
}

/** The fixture plus both edge lists, so one test can assert on cycles and rules. */
function fixture(files: Record<string, string>) {
  const dir = createFixtureDir(files);
  return { dir, graphs: buildRuntimeImportGraphs(dir) };
}

/** A rule list built here, never the shipped one: phase 1b lands `FORBIDDEN_EDGES`
 *  empty, and the real rules arrive with phase 1a's moves. */
const TOOLS_TO_SIDEBAR = { from: 'tools/', to: 'sidebar/', why: 'tools must not load sidebar' };
const SIDEBAR_RULES = [TOOLS_TO_SIDEBAR];

/** A fenced group: it may reach the rest of `sidebar/` only through one file
 *  and one folder, and it always imports itself. Built here, never shipped. */
const FENCED_RULE = {
  from: 'sidebar/compaction/',
  to: 'sidebar/',
  why: 'the group reaches the host only through the files named here',
  except: [
    { to: 'sidebar/compaction/', why: 'the group imports itself' },
    { to: 'sidebar/PromptRun.ts', why: 'the host prompt runner' },
    { to: 'sidebar/allowed/', why: 'a folder the group may use' },
  ],
};
const FENCED_RULES = [FENCED_RULE];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('check-cycles', () => {
  it('detects a 2-file runtime cycle', () => {
    const dir = createFixtureDir({
      'a.ts': "import { b } from './b';\nexport const a = () => b();\n",
      'b.ts': "import { a } from './a';\nexport const b = () => a();\n",
    });
    expect(findRuntimeCycles(dir)).toEqual([['a.ts', 'b.ts']]);
  });

  it('ignores import type', () => {
    const dir = createFixtureDir({
      'a.ts': "import { b } from './b';\nexport type A = { value: number };\nexport const a = b;\n",
      'b.ts': "import type { A } from './a';\nexport const b = (x: A) => x.value;\n",
    });
    expect(findRuntimeCycles(dir)).toEqual([]);
  });

  it('ignores all-type named imports (import { type A, type B })', () => {
    const dir = createFixtureDir({
      'a.ts':
        "import { b } from './b';\nexport type A = string;\nexport type B = number;\nexport const a = b;\n",
      'b.ts':
        "import { type A, type B } from './a';\nexport const b = (x: A, y: B) => `${x}:${y}`;\n",
    });
    expect(findRuntimeCycles(dir)).toEqual([]);
  });

  it('ignores export type and all-type named re-exports', () => {
    const dir = createFixtureDir({
      'a.ts': "import { b } from './b';\nexport type A = string;\nexport const a = b;\n",
      'b.ts':
        "export type { A } from './a';\nexport { type A as A2 } from './a';\nexport const b = 1;\n",
    });
    expect(findRuntimeCycles(dir)).toEqual([]);
  });

  it('still treats mixed type+value named imports as runtime dependencies', () => {
    const specs = extractRuntimeRelativeImports(
      [
        "import type { OnlyType } from './t1';",
        "import { type T1, type T2 } from './t2';",
        "import { type T3, value } from './runtime1';",
        "import DefaultVal, { type T4 } from './runtime2';",
        "export type { T5 } from './t3';",
        "export { type T6 } from './t4';",
        "export { type T7, reExportedVal } from './runtime3';",
        "import { external } from 'zod';",
      ].join('\n'),
    );
    expect(specs).toEqual(['./runtime1', './runtime2', './runtime3']);
  });
});

describe('check-cycles forbidden edges', () => {
  it('reports a forbidden static edge', () => {
    const { graphs } = fixture({
      'tools/x.ts': "import { y } from '../sidebar/y';\nexport const x = () => y();\n",
      'sidebar/y.ts': 'export const y = () => 1;\n',
    });
    expect(findForbiddenEdges(graphs, SIDEBAR_RULES)).toEqual([
      { fromFile: 'tools/x.ts', toFile: 'sidebar/y.ts', rule: TOOLS_TO_SIDEBAR },
    ]);
  });

  it('does not report the same edge as import type', () => {
    const { graphs } = fixture({
      'tools/x.ts': "import type { Y } from '../sidebar/y';\nexport type X = Y;\n",
      'sidebar/y.ts': 'export type Y = number;\n',
    });
    // No static edge at all, so the rule has nothing it could match.
    expect(graphs.static.get('tools/x.ts')).toEqual([]);
    expect(findForbiddenEdges(graphs, SIDEBAR_RULES)).toEqual([]);
  });

  it('does not report the reverse direction', () => {
    const { graphs } = fixture({
      'sidebar/y.ts': "import { x } from '../tools/x';\nexport const y = () => x();\n",
      'tools/x.ts': 'export const x = () => 1;\n',
    });
    expect(graphs.static.get('sidebar/y.ts')).toEqual(['tools/x.ts']);
    expect(findForbiddenEdges(graphs, SIDEBAR_RULES)).toEqual([]);
  });

  it('reports a forbidden dynamic import inside a function body', () => {
    const { graphs } = fixture({
      'tools/x.ts':
        'export async function x(): Promise<number> {\n' +
        "  const { y } = await import('../sidebar/y');\n" +
        '  return y();\n' +
        '}\n',
      'sidebar/y.ts': 'export function y(): number { return 1; }\n',
    });
    expect(findForbiddenEdges(graphs, SIDEBAR_RULES)).toEqual([
      { fromFile: 'tools/x.ts', toFile: 'sidebar/y.ts', rule: TOOLS_TO_SIDEBAR },
    ]);
  });

  it('reports a forbidden require() inside a function body, and keeps it out of the cycle check', () => {
    const { dir, graphs } = fixture({
      'tools/x.ts':
        'export function x(): number {\n' +
        "  const { y } = require('../sidebar/y') as { y: () => number };\n" +
        '  return y();\n' +
        '}\n',
      'sidebar/y.ts': 'export function y(): number { return 1; }\n',
    });
    // `require()` is a lazy load under another name (`seededBrowser.ts:83` uses
    // it for exactly that), so it is a real edge for the direction rules and
    // still not one the cycle check may use.
    expect(graphs.static.get('tools/x.ts')).toEqual([]);
    expect(graphs.dynamic.get('tools/x.ts')).toEqual(['sidebar/y.ts']);
    expect(findForbiddenEdges(graphs, SIDEBAR_RULES)).toEqual([
      { fromFile: 'tools/x.ts', toFile: 'sidebar/y.ts', rule: TOOLS_TO_SIDEBAR },
    ]);
    expect(findRuntimeCycles(dir)).toEqual([]);
  });

  it('does not let a dynamic import create a cycle', () => {
    const { dir, graphs } = fixture({
      'a.ts': "import { b } from './b';\nexport const a = () => b();\n",
      'b.ts':
        'export async function b(): Promise<unknown> {\n' +
        "  const { a } = await import('./a');\n" +
        '  return a();\n' +
        '}\n',
    });
    // The edge is real — it is simply not an edge the cycle check may use.
    expect(graphs.dynamic.get('b.ts')).toEqual(['a.ts']);
    expect(findRuntimeCycles(dir)).toEqual([]);
  });

  it('reports an edge carried both statically and dynamically once', () => {
    const { graphs } = fixture({
      'tools/x.ts':
        "import { y } from '../sidebar/y';\n" +
        'export async function x(): Promise<number> {\n' +
        "  const { loadY } = await import('../sidebar/y');\n" +
        '  return loadY(y);\n' +
        '}\n',
      'sidebar/y.ts': 'export const y = 1;\nexport const loadY = (v: number) => v;\n',
    });
    const violations = findForbiddenEdges(graphs, SIDEBAR_RULES);
    expect(violations.map((v) => `${v.fromFile} -> ${v.toFile}`)).toEqual([
      'tools/x.ts -> sidebar/y.ts',
    ]);
  });

  it('reads a rule prefix as a folder, so a sibling file and a slash-less rule agree', () => {
    const { graphs } = fixture({
      'tools/x.ts': "import { y } from '../sidebarHelpers/y';\nexport const x = () => y();\n",
      'sidebarHelpers/y.ts': 'export const y = () => 1;\n',
    });
    // `sidebar` without the slash is still `sidebar/`, never `sidebarHelpers/`.
    expect(findForbiddenEdges(graphs, [{ from: 'tools', to: 'sidebar', why: 'no' }])).toEqual([]);
  });

  it('keeps a dynamic import of a type out of both lists', () => {
    const source = [
      "export type W = { wakes: import('./taskXml').Wake[] | null };",
      'export async function f(): Promise<unknown> {',
      "  const { g } = await import('./real');",
      '  return g;',
      '}',
    ].join('\n');
    expect(extractDynamicRelativeImports(source)).toEqual(['./real']);
    expect(extractRuntimeRelativeImports(source)).toEqual([]);
  });
});

describe('check-cycles except', () => {
  it('does not report an edge to an excepted file', () => {
    const { graphs } = fixture({
      'sidebar/compaction/x.ts': "import { run } from '../PromptRun';\nexport const x = run;\n",
      'sidebar/PromptRun.ts': 'export const run = () => 1;\n',
    });
    // The edge is there; the rule's `except` is what makes it not a violation.
    expect(graphs.static.get('sidebar/compaction/x.ts')).toEqual(['sidebar/PromptRun.ts']);
    expect(findForbiddenEdges(graphs, FENCED_RULES)).toEqual([]);
  });

  it('does not report an edge to a file inside an excepted folder', () => {
    const { graphs } = fixture({
      'sidebar/compaction/x.ts':
        "import { helper } from '../allowed/helper';\nexport const x = helper;\n",
      'sidebar/allowed/helper.ts': 'export const helper = () => 1;\n',
    });
    expect(graphs.static.get('sidebar/compaction/x.ts')).toEqual(['sidebar/allowed/helper.ts']);
    expect(findForbiddenEdges(graphs, FENCED_RULES)).toEqual([]);
  });

  it('does not let an excepted file excuse a longer name that starts with it', () => {
    const { graphs } = fixture({
      'sidebar/compaction/x.ts': "import { run } from '../PromptRunner';\nexport const x = run;\n",
      'sidebar/PromptRunner.ts': 'export const run = () => 1;\n',
    });
    expect(findForbiddenEdges(graphs, FENCED_RULES)).toEqual([
      {
        fromFile: 'sidebar/compaction/x.ts',
        toFile: 'sidebar/PromptRunner.ts',
        rule: FENCED_RULE,
      },
    ]);
  });

  it('still reports an edge no except entry covers', () => {
    const { graphs } = fixture({
      'sidebar/compaction/x.ts': "import { other } from '../other';\nexport const x = other;\n",
      'sidebar/other.ts': 'export const other = () => 1;\n',
    });
    expect(findForbiddenEdges(graphs, FENCED_RULES)).toEqual([
      { fromFile: 'sidebar/compaction/x.ts', toFile: 'sidebar/other.ts', rule: FENCED_RULE },
    ]);
  });

  it('does not report the group importing itself', () => {
    const { graphs } = fixture({
      'sidebar/compaction/x.ts': "import { y } from './y';\nexport const x = y;\n",
      'sidebar/compaction/y.ts': 'export const y = () => 1;\n',
    });
    expect(graphs.static.get('sidebar/compaction/x.ts')).toEqual(['sidebar/compaction/y.ts']);
    expect(findForbiddenEdges(graphs, FENCED_RULES)).toEqual([]);
  });
});

describe('check-cycles on the real trees', () => {
  it('the real webview tree has no runtime cycle', () => {
    const webviewSrc = fileURLToPath(new URL('../../webview-ui/src', import.meta.url));
    expect(findRuntimeCycles(webviewSrc)).toEqual([]);
  });
});
