import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractRuntimeRelativeImports, findRuntimeCycles } from '../../scripts/check-cycles.mjs';

const tempDirs: string[] = [];

function createFixtureDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-check-cycles-'));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, 'utf8');
  }
  return dir;
}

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
