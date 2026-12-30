import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { classifyShellCommand } from '../../src/tools/shellPolicy';
import type { ShellSecretCheck } from '../../src/tools/shellPolicy';
import { TOO_LARGE, recursiveSearchTaint } from '../../src/tools/recursiveSecretSearch';
import { secretPatternsFor } from '../../src/tools/secretPaths';

/**
 * Recursive searches (`grep -r KEY .`, `rg -uu KEY`, `findstr /s`, `Select-String`
 * over `Get-ChildItem -Recurse`) get NO card. They taint the chat only when the tree
 * they search holds a secret file that THIS tool would not skip: `rg` without
 * `--hidden`/`-uu` skips dotfiles, grep, findstr and Get-ChildItem do not.
 * Without a folder to list, nothing taints.
 */
const HOME = 'C:/Users/someone';

let root = '';
const folder = (name: string) => path.join(root, name);
const inFolder = (name: string): ShellSecretCheck => ({
  home: HOME,
  platform: process.platform,
  cwd: folder(name),
});

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-recursive-'));
  const layout: Record<string, string[]> = {
    plain: ['notes.txt', 'app.ts'],
    pem: ['key.pem', 'readme.md'],
    dotenv: ['.env', 'readme.md'],
    nested: ['src/app.ts', 'src/config/.env'],
    // A secret only inside a dependency folder: the walk never descends into it.
    modules: ['node_modules/pkg/.env', 'readme.md'],
    wide: ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'],
  };
  for (const [name, files] of Object.entries(layout)) {
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(folder(name), file)), { recursive: true });
      fs.writeFileSync(path.join(folder(name), file), '');
    }
  }
});
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** [command, shell, folder, does the chat get tainted]. */
const rows: readonly (readonly [string, 'bash' | 'pwsh', string, boolean])[] = [
  // Taints: the tree holds a dotfile secret that the tool reads.
  ['grep -r KEY .', 'bash', 'dotenv', true],
  ['grep -R KEY', 'bash', 'dotenv', true],
  ['grep -rn KEY .', 'bash', 'dotenv', true],
  ['rg -uu KEY', 'bash', 'dotenv', true],
  ['rg --hidden KEY', 'bash', 'dotenv', true],
  ['rg --no-ignore --hidden KEY', 'bash', 'dotenv', true],
  ['findstr /s KEY .', 'bash', 'dotenv', true],
  ['Select-String -Pattern KEY -Path . -Recurse', 'pwsh', 'dotenv', true],
  ['gci -Recurse | Select-String KEY', 'pwsh', 'dotenv', true],
  ['findstr /s KEY .', 'pwsh', 'dotenv', true],
  ['grep -r KEY src', 'bash', 'nested', true],
  // Taints: a non-dotfile secret that plain rg reads.
  ['rg KEY', 'bash', 'pem', true],
  ['grep -r KEY .', 'bash', 'pem', true],
  ['gci -Recurse | Select-String KEY', 'pwsh', 'pem', true],
  // Does not taint: rg skips the dotfile; no secret in the tree; not a search.
  ['rg KEY', 'bash', 'dotenv', false],
  ['rg --no-ignore KEY', 'bash', 'dotenv', false],
  ['rg KEY', 'bash', 'nested', false],
  ['grep -r KEY .', 'bash', 'plain', false],
  ['rg KEY', 'bash', 'plain', false],
  ['grep foo src/a.ts', 'bash', 'pem', false],
  ['grep -r KEY nosuch', 'bash', 'dotenv', false],
  ['Get-ChildItem -Recurse', 'pwsh', 'dotenv', false],
  // node_modules is skipped when the walk starts at the root…
  ['grep -r KEY .', 'bash', 'modules', false],
  ['Get-ChildItem -Recurse | Select-String KEY', 'pwsh', 'modules', false],
  // …but a search whose root names it is walked.
  ['grep -r KEY node_modules', 'bash', 'modules', true],
  // An absolute folder operand is searched, not the cwd; `/x` is a path, not a switch.
  ['grep -r KEY {root:dotenv}', 'bash', 'plain', true],
  ['rg -uu KEY {root:dotenv}', 'bash', 'plain', true],
  ['rg -u KEY {root:dotenv}', 'bash', 'plain', false],
  ['findstr /s KEY *', 'bash', 'dotenv', true],
  // rg hidden flags: two -u tokens, -uu in a cluster, -. in a cluster.
  ['rg -u -u KEY', 'bash', 'dotenv', true],
  ['rg -iuu KEY', 'bash', 'dotenv', true],
  ['rg -. KEY', 'bash', 'dotenv', true],
  ['rg -i. KEY', 'bash', 'dotenv', true],
  ['rg -u KEY', 'bash', 'dotenv', false],
  ['rg -iu KEY', 'bash', 'dotenv', false],
];

describe('a recursive search taints the chat only for a secret it would read', () => {
  it.each(rows)('%s (%s) in %s → taints: %s', (command, shell, dir, taints) => {
    // `{root:NAME}` is a fixture folder as a root-anchored operand (`/Users/...`, no drive),
    // known only once beforeAll ran. It is the `/abs` form a shell passes to grep or rg.
    const spelled = command.replace(/\{root:(\w+)\}/gu, (_, name: string) =>
      folder(name)
        .replace(/^[A-Za-z]:/u, '')
        .replace(/\\/gu, '/'),
    );
    const result = classifyShellCommand(spelled, shell, inFolder(dir));
    expect(result.classification).not.toBe('dangerous');
    expect(result.approvalKey).toBeUndefined();
    if (taints) expect(result.readSecretIgnoringAllowList).toBeDefined();
    else expect(result.readSecretIgnoringAllowList).toBeUndefined();
  });

  it('a tree the entry budget cannot finish taints (fail closed)', () => {
    // Five files, a budget of three entries: the walk cannot finish, so it taints.
    const hit = recursiveSearchTaint([['grep', '-r', 'KEY', '.']], [], {
      patterns: secretPatternsFor(undefined),
      home: HOME,
      platform: process.platform,
      cwd: folder('wide'),
      limits: { entries: 3, millis: 60_000 },
    });
    expect(hit).toBe(TOO_LARGE);
  });

  it('a walk that runs out of time taints (fail closed)', () => {
    // A negative budget is exceeded by any elapsed time, so the time path is taken
    // on the first folder without depending on how fast the disk is.
    const hit = recursiveSearchTaint([['grep', '-r', 'KEY', '.']], [], {
      patterns: secretPatternsFor(undefined),
      home: HOME,
      platform: process.platform,
      cwd: folder('plain'),
      limits: { entries: 5000, millis: -1 },
    });
    expect(hit).toBe(TOO_LARGE);
  });

  it('grep -r from a worktree root skips node_modules and .git before the entry cap counts them', () => {
    // A fixture tree, not the checkout (a checkout's .forge/tmp holds many worktrees,
    // each with node_modules, so its size depends on the machine). The tree holds 7,000
    // entries in all: 6,000 inside node_modules and .git together, over the 5,000 cap,
    // and about 1,000 ordinary entries elsewhere. Only the skip keeps it under the cap.
    // The time budget is injected generously so the assertion is about the entry path
    // only: no wall-clock assertion in the suite. The time branch is covered above.
    const worktree = folder('worktree');
    const fill = (dir: string, count: number): void => {
      fs.mkdirSync(dir, { recursive: true });
      for (let index = 0; index < count; index++) {
        fs.writeFileSync(path.join(dir, `f${index}.txt`), '');
      }
    };
    fill(path.join(worktree, 'node_modules'), 3000);
    fill(path.join(worktree, '.git'), 3000);
    fill(path.join(worktree, 'src'), 1000);
    const hit = recursiveSearchTaint([['grep', '-r', 'foo', '.']], [], {
      patterns: secretPatternsFor(undefined),
      home: HOME,
      platform: process.platform,
      cwd: worktree,
      limits: { entries: 5000, millis: 60_000 },
    });
    expect(hit).not.toBe(TOO_LARGE);
  });

  it('a finished walk is reused for 30 s, then walked again', () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      const dir = path.join(root, 'cache-walk');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'notes.txt'), '');
      const search = () =>
        recursiveSearchTaint([['grep', '-r', 'KEY', '.']], [], {
          patterns: secretPatternsFor(undefined),
          home: HOME,
          platform: process.platform,
          cwd: dir,
        });
      expect(search()).toBeUndefined();
      fs.writeFileSync(path.join(dir, '.env'), '');
      // Within the TTL the earlier walk answers, so the new secret is not seen yet.
      vi.advanceTimersByTime(29_000);
      expect(search()).toBeUndefined();
      // Past the TTL the folder is walked again and the new secret taints the chat.
      vi.advanceTimersByTime(2_000);
      expect(search()).toBe('**/.env');
    } finally {
      vi.useRealTimers();
    }
  });

  it('with no folder to list, a recursive search never taints', () => {
    const result = classifyShellCommand('grep -r KEY .', 'bash', {
      home: HOME,
      platform: 'win32',
    });
    expect(result.classification).not.toBe('dangerous');
    expect(result.readSecretIgnoringAllowList).toBeUndefined();
  });
});
