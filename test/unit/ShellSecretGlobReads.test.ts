import { describe, expect, it } from 'vitest';
import { classifyShellCommand } from '../../src/tools/shellPolicy';
import type { ShellSecretCheck } from '../../src/tools/shellPolicy';
import { DEFAULT_SECRET_PATTERNS } from '../../src/tools/secretPaths';
import { globSecretPattern } from '../../src/tools/secretReadTargets';

/**
 * Reads whose PATH is a glob or a `<rev>:<path>` form. The literal `cat .env` was
 * always caught; these spellings of the same file were not, because the token
 * `.e*` names no file the matcher knows. Each "asks" row must classify `dangerous`
 * with the allow-list-blind secret read set; a glob that could cover several or
 * unknown files has no single file to key the card on, so it carries no approval key.
 * Each "free" row is an ordinary read and must stay `read_only` with no secret facts.
 */
const HOME = 'C:/Users/someone';
const win: ShellSecretCheck = { home: HOME, platform: 'win32' };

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
];
const askPwsh = ['gc .env*', 'Get-Content .e*', 'type .env*', 'cat .en?'];
const freeBash = [
  'cat .env.example',
  'cat *.ts',
  'git show HEAD:src/a.ts',
  'git show HEAD~1:README.md',
  'head README*',
  'find . -name "*.ts"',
];
const freePwsh = ['gc *.md', 'type .env.example', 'cat *.ts', 'Get-Content README*'];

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
        listNames: listing(['my-deploy.key', 'readme.md']),
      }),
    ).toBe('*.key');
  });
  it('stays free when no listed name the glob matches is a secret', () => {
    expect(
      globSecretPattern('my-*', DEFAULT_SECRET_PATTERNS, {
        ...common,
        listNames: listing(['readme.md', 'my-notes.txt']),
      }),
    ).toBeUndefined();
  });
});
