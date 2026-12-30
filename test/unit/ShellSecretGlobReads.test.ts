import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classifyShellCommand } from '../../src/tools/shellPolicy';
import type { ShellSecretCheck } from '../../src/tools/shellPolicy';
import { DEFAULT_SECRET_PATTERNS } from '../../src/tools/secretPaths';
import { globSecretPattern } from '../../src/tools/secretReadTargets';

/**
 * Reads whose PATH is a glob or a `<rev>:<path>` form.
 *
 * Two kinds of glob. A glob with a literal tied to a secret name (`.e*`, `.en?`,
 * `.e[n]v`, `*.pem`, `id_rsa*`) asks even when no such file exists yet. A glob made
 * only of wildcards (`*`, `?`, `*.*`) asks only when the working folder really holds
 * a secret file it matches: an ordinary `cat *` must stay free. Bash never lets a
 * leading wildcard match a dot-name; PowerShell does.
 */
const HOME = 'C:/Users/someone';
const win: ShellSecretCheck = { home: HOME, platform: 'win32' };

/** Real folders, so the folder listing is exercised without a fake reader. */
let root = '';
const folder = (name: string) => path.join(root, name);
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-glob-'));
  const layout: Record<string, string[]> = {
    plain: ['notes.txt', 'readme.md', 'app.ts'],
    pem: ['key.pem', 'readme.md'],
    dotenv: ['.env', 'readme.md'],
    creds: ['credentials.json', 'readme.md'],
  };
  for (const [name, files] of Object.entries(layout)) {
    fs.mkdirSync(folder(name));
    for (const file of files) fs.writeFileSync(path.join(folder(name), file), '');
  }
});
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const inFolder = (name: string): ShellSecretCheck => ({
  home: HOME,
  platform: process.platform,
  cwd: folder(name),
});

const askBash = [
  'cat .env*',
  'cat .e*',
  'cat .en?',
  'cat ./.e[n]v',
  'git show HEAD:.env',
  'git show :0:.env',
  'cat .e{n,x}v',
  'head id_rsa*',
  'base64 *.pem',
  'find . -name ".env*" -exec cat {} +',
  // A secret basename behind a wildcard directory is still the secret file.
  'cat */.env',
  'cat **/.env',
  'cat */.env*',
  // Wildcard-free basenames tied to a covered secret name, however the path is spelled.
  'cat cred*.json',
];
const askPwsh = ['gc .env*', 'Get-Content .e*', 'type .env*', 'cat .en?', 'gc */.env'];
const freeBash = [
  'cat .env.example',
  'cat *.ts',
  'git show HEAD:src/a.ts',
  'git show HEAD~1:README.md',
  'head README*',
  'find . -name "*.ts"',
  // Wildcard-only globs and name-only finds: nothing to read until the folder holds a secret.
  'cat *',
  'head *',
  'cat *.*',
  'ls *',
  'find . -name "*.pem"',
  'find . -name ".env*"',
  // Ordinary names behind a glob: the basename matches no secret, and no folder is listed.
  'cat *.json',
  'cat src/*.json',
  'cat test/fixtures/*.json',
  'cat */*.ts',
  'cat */README.md',
  // A source file whose name contains `.env.`: a code file, not a secret.
  'cat src/*.env.ts',
  'cat src/*.env.d.ts',
];
const freePwsh = [
  'gc *.md',
  'type .env.example',
  'cat *.ts',
  'Get-Content README*',
  'gc *.json',
  'gc src/*.env.ts',
];

describe('a secret read spelled as a glob or a rev:path asks', () => {
  it.each(askBash.map((command) => [command, 'bash'] as const))(
    '%s (bash) → dangerous, secret read, no single-file key',
    (command, shell) => {
      const result = classifyShellCommand(command, shell, win);
      expect(result.classification).toBe('dangerous');
      expect(result.rule?.description).toMatch(/^reads a secret path \(/u);
      expect(result.readSecretIgnoringAllowList).toBeDefined();
      expect(result.approvalKey).toBeUndefined();
    },
  );

  it.each(askPwsh.map((command) => [command, 'pwsh'] as const))(
    '%s (pwsh) → dangerous, secret read, no single-file key',
    (command, shell) => {
      const result = classifyShellCommand(command, shell, win);
      expect(result.classification).toBe('dangerous');
      expect(result.rule?.description).toMatch(/^reads a secret path \(/u);
      expect(result.readSecretIgnoringAllowList).toBeDefined();
      expect(result.approvalKey).toBeUndefined();
    },
  );

  it.each([
    ['cat *', 'bash', 'pem'],
    ['cat *', 'pwsh', 'pem'],
    ['gc *', 'pwsh', 'dotenv'],
    ['cat *.json', 'bash', 'creds'],
    ['gc *.json', 'pwsh', 'creds'],
    ['cat .e*', 'bash', 'plain'],
    ['cat .e*', 'pwsh', 'plain'],
    ['find . -name ".env*" -exec cat {} +', 'bash', 'plain'],
  ] as const)('%s (%s) in a folder holding a secret it matches → asks', (command, shell, dir) => {
    const result = classifyShellCommand(command, shell, inFolder(dir));
    expect(result.classification).toBe('dangerous');
    expect(result.readSecretIgnoringAllowList).toBeDefined();
  });
});

describe('an ordinary read or a template stays free', () => {
  it.each(freeBash.map((command) => [command, 'bash'] as const))(
    '%s (bash) → read_only, no secret facts',
    (command, shell) => {
      const result = classifyShellCommand(command, shell, win);
      expect(result.classification).toBe('read_only');
      expect(result.readSecretIgnoringAllowList).toBeUndefined();
      expect(result.approvalKey).toBeUndefined();
    },
  );

  it.each(freePwsh.map((command) => [command, 'pwsh'] as const))(
    '%s (pwsh) → read_only, no secret facts',
    (command, shell) => {
      const result = classifyShellCommand(command, shell, win);
      expect(result.classification).toBe('read_only');
      expect(result.readSecretIgnoringAllowList).toBeUndefined();
      expect(result.approvalKey).toBeUndefined();
    },
  );

  it.each([
    ['cat *', 'bash', 'plain'],
    ['head *', 'bash', 'plain'],
    ['cat *.*', 'bash', 'plain'],
    ['cat *', 'bash', 'dotenv'],
    ['cat ?env', 'bash', 'dotenv'],
    ['find . -name "*.pem"', 'bash', 'pem'],
    ['find . -name ".env*"', 'bash', 'dotenv'],
    ['ls *', 'bash', 'pem'],
    ['gc *.md', 'pwsh', 'pem'],
    ['cat *.json', 'bash', 'plain'],
    ['cat *.json', 'bash', 'pem'],
  ] as const)('%s (%s) in a folder with no matching secret → read_only', (command, shell, dir) => {
    const result = classifyShellCommand(command, shell, inFolder(dir));
    expect(result.classification).toBe('read_only');
    expect(result.readSecretIgnoringAllowList).toBeUndefined();
  });
});

/** A glob can also name a file that exists now under a name no covered witness has:
 *  `my-*` is judged against the folder's names, with the listing injected. */
describe('a glob is judged against the names in its folder', () => {
  const listing = (names: readonly string[]) => () => names;
  const common = { home: HOME, platform: 'win32' as const, cwd: 'C:/proj' };
  it('asks when a listed file the glob matches is a secret', () => {
    expect(
      globSecretPattern('my-*', DEFAULT_SECRET_PATTERNS, {
        ...common,
        shell: 'bash',
        listNames: listing(['my-deploy.key', 'readme.md']),
      }),
    ).toBe('*.key');
  });
  it('stays free when no listed name the glob matches is a secret', () => {
    expect(
      globSecretPattern('my-*', DEFAULT_SECRET_PATTERNS, {
        ...common,
        shell: 'bash',
        listNames: listing(['readme.md', 'my-notes.txt']),
      }),
    ).toBeUndefined();
  });
  it('bash: a leading wildcard does not match a dot-name; pwsh does', () => {
    const names = listing(['.env']);
    expect(
      globSecretPattern('?env', DEFAULT_SECRET_PATTERNS, {
        ...common,
        shell: 'bash',
        listNames: names,
      }),
    ).toBeUndefined();
    expect(
      globSecretPattern('?env', DEFAULT_SECRET_PATTERNS, {
        ...common,
        shell: 'pwsh',
        listNames: names,
      }),
    ).toBe('**/.env');
  });
});
