import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classifyShellCommand } from '../../src/tools/shellPolicy';
import type { ShellSecretCheck } from '../../src/tools/shellPolicy';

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
];

describe('a recursive search taints the chat only for a secret it would read', () => {
  it.each(rows)('%s (%s) in %s → taints: %s', (command, shell, dir, taints) => {
    const result = classifyShellCommand(command, shell, inFolder(dir));
    expect(result.classification).not.toBe('dangerous');
    expect(result.approvalKey).toBeUndefined();
    if (taints) expect(result.readSecretIgnoringAllowList).toBeDefined();
    else expect(result.readSecretIgnoringAllowList).toBeUndefined();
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
