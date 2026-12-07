import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildArchGraph, renderArchGraphHtml } from '../../scripts/arch-graph.mjs';

const tempDirs: string[] = [];

function createFixtureDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-arch-graph-'));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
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

describe('arch-graph', () => {
  it('builds file and subsystem nodes/edges while ignoring type-only imports and .d.ts files', () => {
    const rootDir = createFixtureDir({
      'src/extension.ts': [
        "import { run } from './sidebar/host.js';",
        "import type { Config } from './config/types';",
        'export const start = () => run();',
      ].join('\n'),
      'src/sidebar/host.ts': [
        "import { helper } from '../util/help';",
        "export async function run() { await import('../llm/client'); return helper(); }",
      ].join('\n'),
      'src/util/help.ts': 'export const helper = () => 1;\n',
      'src/llm/client.ts': "export const ping = () => 'ok';\n",
      'src/config/types.ts': 'export interface Config { ok: boolean; }\n',
      'src/ambient.d.ts': 'declare const __DEV__: boolean;\n',
      'webview-ui/src/App.tsx':
        "import { Panel } from './components/Panel';\nexport const App = () => Panel;\n",
      'webview-ui/src/components/Panel.tsx': 'export const Panel = null;\n',
    });

    const graph = buildArchGraph({ rootDir, dirs: ['src', 'webview-ui/src'] });

    expect(graph.stats.totalFiles).toBe(7);
    expect(graph.nodes.some((n) => n.id === 'src/ambient.d.ts')).toBe(false);

    expect(graph.edges).toEqual([
      { from: 'src/extension.ts', to: 'src/sidebar/host.ts', kind: 'static' },
      { from: 'src/sidebar/host.ts', to: 'src/llm/client.ts', kind: 'dynamic' },
      { from: 'src/sidebar/host.ts', to: 'src/util/help.ts', kind: 'static' },
      { from: 'webview-ui/src/App.tsx', to: 'webview-ui/src/components/Panel.tsx', kind: 'static' },
    ]);

    const host = graph.nodes.find((n) => n.id === 'src/sidebar/host.ts');
    expect(host).toMatchObject({ group: 'src/sidebar', loc: 2, inDegree: 1, outDegree: 2 });

    expect(graph.groupEdges).toEqual([
      { from: 'src', to: 'src/sidebar', weight: 1 },
      { from: 'src/sidebar', to: 'src/llm', weight: 1 },
      { from: 'src/sidebar', to: 'src/util', weight: 1 },
      { from: 'webview-ui/src', to: 'webview-ui/src/components', weight: 1 },
    ]);
  });

  it('renders a self-contained offline HTML document with escaped JSON payload', () => {
    const rootDir = createFixtureDir({
      'src/a/index.ts': "import { b } from '../b/mod';\nexport const a = b;\n",
      'src/b/mod.ts': 'export const b = "</script><script>alert(1)</script>";\n',
    });

    const graph = buildArchGraph({ rootDir, dirs: ['src'] });
    const html = renderArchGraphHtml(graph);

    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('Forge Architecture Graph');
    expect(html).toContain('id="view-groups"');
    expect(html).toContain('id="view-files"');
    expect(html).toContain('id="search-box"');
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).toContain('"totalFiles":2');
  });
});
