import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveGitRequest } from '../../src/tools/gitRepo';
import {
  MAX_OUTPUT_CHARS_CEILING,
  parseExecOutputOptions,
  runShellInForeground,
  spawnAndWait,
  stripAnsi,
  resolveExecCwd,
} from '../../src/tools/execHelpers';
import { ShellOutputCollector } from '../../src/tools/shellOutput';
import { shutdownJobKeeper } from '../../src/util/windowsJobKeeper';
import { removeTreeWhenFree } from '../support/removeTempTree';
import * as vscode from 'vscode';
import { workspace as mockWorkspace } from '../support/vscode';

const ESC = String.fromCharCode(27);

// Every spawn in this file goes through the job keeper now, and the real keeper
// is PowerShell. Point the seam at the fake keeper for the whole file, from
// before the first test: the keeper is a per-process singleton, so a real one
// started by an earlier test in the file would answer the later ones too. The
// log path is fixed here as well, because the fake reads it once at startup.
let keeperRoot = '';
let keeperLog = '';

beforeAll(() => {
  keeperRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-job-keeper-'));
  keeperLog = path.join(keeperRoot, 'commands.log');
  fs.writeFileSync(keeperLog, '');
  process.env.FORGE_JOB_KEEPER_CMD = path.join(
    process.cwd(),
    'test',
    'support',
    'fakeJobKeeper.cjs',
  );
  process.env.FORGE_JOB_KEEPER_LOG = keeperLog;
});

afterAll(async () => {
  shutdownJobKeeper();
  delete process.env.FORGE_JOB_KEEPER_CMD;
  delete process.env.FORGE_JOB_KEEPER_LOG;
  // The keeper is a child process that had this folder's file open, and Windows
  // will not remove a folder while something still holds it: poll until free.
  await removeTreeWhenFree(keeperRoot);
});

/** The `job <token> <pid>` lines the keeper has been asked for so far. */
function jobLines(): string[] {
  return fs
    .readFileSync(keeperLog, 'utf8')
    .split('\n')
    .filter((line) => /^job \d+ \d+$/u.test(line));
}

/**
 * The two spellings a Windows folder is asked about in: `C:\x` written as
 * `/c/x` (what Git Bash prints) and as `C:/x` (what a folded cwd comes back
 * as). Both are needed by the cwd tests below and by the git cwd test at the
 * end of this file.
 */
function gitBashSpelling(windowsPath: string): string {
  const slashed = windowsPath.replace(/\\/gu, '/');
  // `C:` becomes the single leading `/c` Git Bash writes, so the colon goes
  // with the drive letter instead of sitting in the middle of the path.
  return `/${slashed[0]!.toLowerCase()}${slashed.slice(2)}`;
}

function foldedSpelling(windowsPath: string): string {
  return windowsPath.replace(/\\/gu, '/');
}

/**
 * Runs `body` with the workspace root pointed at a temp folder holding
 * `vs code apps/Forge`, plus `file name.txt` as the file case. Module scope
 * now: the Git Bash cwd tests below and the git cwd test at the end of this
 * file need the same stand-in, and neither is the space case.
 */
function withWorkspace(body: (root: string) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-shell-cwd-workspace-'));
  fs.mkdirSync(path.join(root, 'vs code apps', 'Forge'), { recursive: true });
  fs.writeFileSync(path.join(root, 'file name.txt'), '');
  const folders = mockWorkspace.workspaceFolders;
  const previous = folders ? [...folders] : undefined;
  folders?.splice(0, Infinity, { uri: vscode.Uri.file(root) });
  try {
    body(root);
  } finally {
    folders?.splice(0, Infinity, ...(previous ?? []));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('stripAnsi', () => {
  it('strips SGR color codes', () => {
    const colored = `${ESC}[36m RUN ${ESC}[39m${ESC}[31m1 failed${ESC}[39m`;
    expect(stripAnsi(colored)).toBe(' RUN 1 failed');
  });

  it('strips cursor/erase codes (K, G) alongside color', () => {
    const noisy = `${ESC}[2K${ESC}[1G${ESC}[1m${ESC}[36mvitest${ESC}[0m done`;
    expect(stripAnsi(noisy)).toBe('vitest done');
  });

  it('leaves plain text untouched', () => {
    expect(stripAnsi('no codes here')).toBe('no codes here');
  });
});

describe('background output helpers', () => {
  it('keeps oversized text output limits as a refusal with a file alternative', () => {
    expect(() =>
      parseExecOutputOptions({ max_output_chars: MAX_OUTPUT_CHARS_CEILING + 1 }),
    ).toThrow(/redirect.*file/iu);
  });

  it('classifies a missing executable', async () => {
    await expect(
      spawnAndWait('forge-definitely-missing-executable', [], process.cwd(), 1_000),
    ).rejects.toMatchObject({ kind: 'missing_executable' });
  });

  it('classifies a missing working directory separately from a missing executable', async () => {
    const cwd = path.join(os.tmpdir(), `forge-missing-cwd-${Date.now()}`);
    await expect(spawnAndWait(process.execPath, [], cwd, 1_000)).rejects.toMatchObject({
      kind: 'missing_cwd',
    });
  });

  it('resolves shell cwd only to an existing directory', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-shell-cwd-'));
    const folders = mockWorkspace.workspaceFolders;
    const previous = folders ? [...folders] : undefined;
    folders?.splice(0, Infinity, { uri: vscode.Uri.file(root) });
    try {
      let missingError: unknown;
      try {
        resolveExecCwd('build');
      } catch (error) {
        missingError = error;
      }
      expect(missingError).toBeInstanceOf(Error);
      expect((missingError as Error).message).toContain('cwd "build" does not exist');
      expect((missingError as Error).message).toContain(`resolved to ${root}`);
      const file = path.join(root, 'not-a-folder');
      fs.writeFileSync(file, '');
      expect(() => resolveExecCwd('not-a-folder')).toThrow(/is not a folder/u);
    } finally {
      folders?.splice(0, Infinity, ...(previous ?? []));
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // Measured 2026-11-27 over 14 days of logs: every one of the 10 `cwd does not
  // exist` refusals was the same slip — a separator written where the real
  // folder name has a space (`N:/vs code/apps/Forge`). The tool now runs in the
  // folder that does exist and says so, rather than buying the same slip again.
  describe('a cwd whose space was written as a separator', () => {
    it('runs in the real folder and names it in the note', () => {
      withWorkspace((root) => {
        const real = path.join(root, 'vs code apps', 'Forge');
        expect(resolveExecCwd('vs code/apps/Forge')).toEqual({
          cwd: real,
          note:
            `Note: cwd "vs code/apps/Forge" does not exist; ran in ${real} instead, ` +
            'the same path with a space where a separator was.',
        });
      });
    });

    it('adds no note when the folder exists as written', () => {
      withWorkspace((root) => {
        const real = path.join(root, 'vs code apps', 'Forge');
        expect(resolveExecCwd(path.join('vs code apps', 'Forge'))).toEqual({ cwd: real });
      });
    });

    it('refuses a folder that is missing for another reason', () => {
      withWorkspace(() => {
        let message = '';
        try {
          resolveExecCwd('nothing/here');
        } catch (error) {
          message = (error as Error).message;
        }
        expect(message).toContain('cwd "nothing/here" does not exist (resolved to ');
        expect(message).toContain('Create it first');
      });
    });

    it('refuses when the respaced form is a file, not a folder', () => {
      withWorkspace(() => {
        let message = '';
        try {
          resolveExecCwd('file/name.txt');
        } catch (error) {
          message = (error as Error).message;
        }
        expect(message).toContain('cwd "file/name.txt" does not exist (resolved to ');
      });
    });
  });

  // Measured 2026-12-04 over the session logs: a chat passed `cwd:
  // "/n/vs code apps/Forge-audit-c"`, the way Git Bash writes
  // `N:/vs code apps/Forge-audit-c` on Windows. The folder exists, but
  // `path.isAbsolute('/n/x')` is TRUE on Windows (a path from the root of the
  // current drive), so `execCwdPreview` took the POSIX spelling as it is,
  // `fs.statSync` read it as `C:/n/x`, and the call was refused - twice.
  describe('a cwd spelled the way Git Bash writes a Windows drive path', () => {
    it.runIf(process.platform === 'win32')(
      'runs in the folder the Git Bash and Cygwin spellings name, and reports it folded',
      () => {
        withWorkspace((root) => {
          const real = path.join(root, 'vs code apps', 'Forge-audit-c');
          fs.mkdirSync(real, { recursive: true });
          // A Windows spelling is reported exactly as it was written...
          expect(resolveExecCwd(real)).toEqual({ cwd: real });
          expect(resolveExecCwd(foldedSpelling(real))).toEqual({
            cwd: foldedSpelling(real),
          });
          // ...while a POSIX one is folded to the drive letter, upper-case, and
          // gets no note because the folder really is there.
          const folded = foldedSpelling(real);
          for (const spelling of [gitBashSpelling(real), `/cygdrive${gitBashSpelling(real)}`]) {
            const resolved = resolveExecCwd(spelling);
            expect(resolved, spelling).toEqual({ cwd: folded });
            expect(resolved.note, spelling).toBeUndefined();
          }
        });
      },
    );

    it('refuses a /n/... spelling of a folder that really is missing, on every platform', () => {
      withWorkspace(() => {
        const missing = `/n/forge-fold-absent-${Date.now()}-nope`;
        let message = '';
        try {
          resolveExecCwd(missing);
        } catch (error) {
          message = (error as Error).message;
        }
        // Windows folds this to `N:/forge-fold-absent-…`, Linux and macOS keep
        // it as it is; either way the folder is simply not there, and the refusal
        // names the spelling the model wrote. That the two spellings differ by
        // platform is `DrivePath.test.ts`'s business, not this test's: creating
        // the POSIX folder on Windows would mean writing on the owner's `N:` drive.
        expect(message).toMatch(/does not exist/u);
        expect(message).toContain(`cwd "${missing}" does not exist (resolved to `);
      });
    });
  });

  it('classifies a timeout', async () => {
    await expect(
      spawnAndWait(process.execPath, ['-e', 'setTimeout(() => {}, 1000)'], process.cwd(), 10),
    ).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('cancels the full spawned command promptly', async () => {
    const controller = new AbortController();
    const pending = spawnAndWait(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)'],
      process.cwd(),
      10_000,
      {},
      controller.signal,
    );
    controller.abort();
    await expect(pending).rejects.toMatchObject({ kind: 'cancelled' });
  });

  // The foreground path has its own spawn, not spawnAndWait, so it needs the
  // job object itself: without it, an aborted `sleep 600` under Git Bash
  // outlived the call because the forker that created it was already gone.
  it('protects a foreground command so a cancel takes its children too', async () => {
    const root = fs.mkdtempSync(path.join(keeperRoot, 'foreground-'));
    const askedFor = jobLines().length;
    const controller = new AbortController();
    const collector = new ShellOutputCollector(
      'foreground-protect',
      'call-1',
      1000,
      path.join(root, 'spill'),
    );
    const pending = runShellInForeground(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)'],
      { cwd: process.cwd(), timeoutMs: 10_000, env: {}, signal: controller.signal },
      collector,
    );
    try {
      // A keeper is a cold process: the protocol tests give its first line five
      // seconds, and this is a keeper that earlier tests already started.
      await vi.waitFor(() => expect(jobLines().length).toBeGreaterThan(askedFor), {
        timeout: 5_000,
      });
      controller.abort();
      await expect(pending).resolves.toMatchObject({ code: null, timedOut: false });
    } finally {
      await removeTreeWhenFree(root);
    }
  }, 30_000);

  // Tool sweep 2026-12-23: `notepad x & sleep 2; echo launched` timed out at
  // 120 s. The child the command left running held the output pipes open, so
  // `close` never came. The call must end once the shell has exited, keep the
  // shell's own output, and leave the child running.
  it('ends when the shell exits even though a child it left running holds the pipes', async () => {
    const root = fs.mkdtempSync(path.join(keeperRoot, 'leftover-'));
    const collector = new ShellOutputCollector(
      'foreground-leftover',
      'call-1',
      1000,
      path.join(root, 'spill'),
    );
    const parent = [
      "const { spawn } = require('child_process');",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit', detached: true, windowsHide: true });",
      "console.log('child=' + child.pid);",
      'child.unref();',
      'process.exit(0);',
    ].join('\n');
    let childPid: number | undefined;
    try {
      const result = await runShellInForeground(
        process.execPath,
        ['-e', parent],
        { cwd: process.cwd(), timeoutMs: 20_000, env: {} },
        collector,
      );
      const text = (await collector.finish()).text;
      childPid = Number(/child=(\d+)/u.exec(text)?.[1]);
      expect(result).toMatchObject({ code: 0, timedOut: false });
      expect(result.seconds).toBeLessThan(10);
      expect(childPid).toBeGreaterThan(0);
      // Still alive: a normal exit releases the job instead of killing the tree.
      expect(() => process.kill(childPid ?? 0, 0)).not.toThrow();
    } finally {
      if (childPid) {
        try {
          process.kill(childPid);
        } catch {
          // already gone
        }
      }
      await removeTreeWhenFree(root);
    }
  }, 30_000);
});

// `resolveGitRequest` had the same gap as `execCwdPreview`: `resolveFilePath`
// answers `/n/x` as already absolute, so a Git Bash cwd went into git discovery
// as `C:/n/x` and the tool refused a repository that exists. The real-repo shape
// follows `test/integration/GitCwdAndLocation.test.ts` - a workspace root that
// is not a repository, holding one one level down - because that is the only
// existing test that builds a repository cheaply enough to reuse here;
// `GitBlameRange.test.ts` mocks this module, so it never touches a real one.
describe('a Git Bash cwd reaches the git tools', () => {
  /** Compare through realpath: on Windows the temp root is an 8.3 short name. */
  function samePath(a: string, b: string): boolean {
    return fs.realpathSync.native(a).toLowerCase() === fs.realpathSync.native(b).toLowerCase();
  }

  it.runIf(process.platform === 'win32')(
    'selects the repository the Git Bash spelling of cwd names',
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-git-cwd-fold-'));
      const repoDir = path.join(root, 'subproject');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'a.ts'), 'export const a = 1;', 'utf8');
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
      const folders = mockWorkspace.workspaceFolders;
      const previous = folders ? [...folders] : undefined;
      try {
        folders?.splice(0, Infinity, { uri: vscode.Uri.file(root) });
        const selected = await resolveGitRequest('git_read', gitBashSpelling(repoDir));
        // The repository git runs in is the one the spelling names, not the
        // `C:/…` folder the unfolded spelling pointed at.
        expect(samePath(selected.repo.root, repoDir)).toBe(true);
        expect(selected.paths).toEqual([]);
      } finally {
        folders?.splice(0, Infinity, ...(previous ?? []));
        await removeTreeWhenFree(root);
      }
    },
  );
});
