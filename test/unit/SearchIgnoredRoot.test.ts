import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { setWorkspaceFolders } from '../support/workspaceFolders';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeFindFilesTool } from '../../src/tools/dirTools';
import { resolveRipgrep } from '../../src/tools/RipgrepResolver';
import { makeSearchCodeTool } from '../../src/tools/searchCodeTool';
import { scopeGitignoredGlobPrefix } from '../../src/tools/searchScope';

const ripgrep = resolveRipgrep(vscode.env.appRoot);
const canRunRipgrep = path.isAbsolute(ripgrep.command)
  ? fs.existsSync(ripgrep.command)
  : (() => {
      try {
        execFileSync(ripgrep.command, ['--version'], { stdio: 'ignore' });
        return true;
      } catch {
        return false;
      }
    })();

let workspace: string;

function makeWorkspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-search-ignored-root-'));
  fs.writeFileSync(path.join(root, '.gitignore'), '.bench/\n*.gen.ts\n');
  fs.mkdirSync(path.join(root, '.bench', 'inner', 'test'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, '.bench', 'inner', 'test', 'a.ts'), 'hello\n');
  fs.writeFileSync(path.join(root, 'src', 'b.ts'), 'visible\n');
  fs.writeFileSync(path.join(root, 'src', 'd.gen.ts'), 'generated\n');
  execFileSync('git', ['init'], { cwd: root, stdio: 'ignore' });
  return root;
}

describe.skipIf(!canRunRipgrep)('searches a gitignored folder named by a glob', () => {
  beforeEach(() => {
    workspace = makeWorkspace();
    setWorkspaceFolders({ uri: vscode.Uri.file(workspace) });
  });
  afterEach(() => {
    setWorkspaceFolders();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('find_files lists files under a gitignored literal prefix', async () => {
    const tool = makeFindFilesTool(() => ripgrep);
    const output = await tool.handler({ pattern: '.bench/inner/test/*' }, undefined);
    expect(String(output)).toBe(
      '.bench/inner/test/a.ts\n(`.bench/inner/test` is gitignored; searched it because the pattern names it)',
    );
  });

  it('grep_search finds content under a gitignored literal prefix', async () => {
    const tool = makeSearchCodeTool(() => ripgrep);
    const output = await tool.handler(
      { query: 'hello', include: '.bench/inner/**', literal: true },
      undefined,
    );
    expect(String(output)).toContain('.bench/inner/test/a.ts');
    expect(String(output)).toContain('hello');
    expect(String(output).split('\n').at(-1)).toBe(
      '(`.bench/inner` is gitignored; searched it because the pattern names it)',
    );
  });

  it('keeps parent ignore rules when the glob has no literal prefix', async () => {
    const tool = makeFindFilesTool(() => ripgrep);
    const output = String(await tool.handler({ pattern: '**/*.ts' }, undefined));
    expect(output).not.toContain('.bench/inner/test/a.ts');
  });

  it('does not reroot the crawl when the prefix is not ignored', async () => {
    // Today's behaviour, unchanged: ripgrep lets a positive --glob override a
    // file-level ignore rule, so src/d.gen.ts is listed with or without this fix.
    const tool = makeFindFilesTool(() => ripgrep);
    const output = String(await tool.handler({ pattern: 'src/**' }, undefined));
    expect(output).toContain('src/b.ts');
    expect(output).not.toContain('is gitignored; searched it');
  });

  it('keeps an exact existing path on the named-path behavior', async () => {
    const tool = makeFindFilesTool(() => ripgrep);
    const output = await tool.handler({ pattern: '.bench/inner/test/a.ts' }, undefined);
    expect(String(output)).toBe('.bench/inner/test/a.ts');
  });

  it('keeps absolute grep includes on the absolute-path behavior', async () => {
    const file = path.join(workspace, 'src', 'b.ts');
    const tool = makeSearchCodeTool(() => ripgrep);
    const output = String(
      await tool.handler({ query: 'visible', include: file, literal: true }, undefined),
    );
    expect(output).toContain('visible');
    expect(output).not.toContain('is gitignored; searched it because the pattern names it');
  });
});

it('keeps the existing scope when a literal prefix is outside a git repository', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-search-no-repo-'));
  const prefix = path.join(root, '.bench');
  fs.mkdirSync(prefix);
  try {
    const unchanged = {
      target: '.',
      glob: '.bench/*',
      explicitPath: false,
      applyExcludes: true,
      rootDir: root.replace(/\\/gu, '/'),
    };
    expect(await scopeGitignoredGlobPrefix('.bench/*', root, unchanged)).toEqual({
      scope: unchanged,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
