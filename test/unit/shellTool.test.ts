import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { setWorkspaceFolders } from '../support/workspaceFolders';
import { describe, expect, it, vi } from 'vitest';
import {
  formatResult,
  makeShellTool,
  withPathEntry,
  gitBashDir,
  posixIdioms,
} from '../../src/tools/shellTool';
import { BackgroundExecutionManager } from '../../src/tools/BackgroundExecutionManager';
import { deliverBackgroundExitNotice } from '../../src/sidebar/backgroundExitNotice';
import { unattendedConversations } from '../../src/chat/unattendedConversations';
import { TEST_BASH } from '../support/bash';
import { expectText } from '../support/toolResult';
import type { ForgeConfig } from '../../src/config/types';
import type { RunnerProbe } from '../../src/tools/execProgramResolver';

const pwshConfig = { permissions: { exec: { shell: 'pwsh' } } } as unknown as ForgeConfig;
const context = (extra: Record<string, unknown> = {}) => ({ beforeMutate: () => {}, ...extra });
const bashArgs = (command: string) => ({
  command,
  ...(process.platform === 'win32' ? { shell: 'bash' } : {}),
});

describe.skipIf(!TEST_BASH)('shell bash execution', () => {
  it('runs Git Bash with -c (or bash -c elsewhere) and returns ordered pipeline output', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-shell-run-'));
    const restorePrevious = setWorkspaceFolders({ uri: vscode.Uri.file(root) });
    try {
      const direct = spawnSync(TEST_BASH!, ['-c', 'printf "git-bash-ready"'], { encoding: 'utf8' });
      expect(direct.status).toBe(0);
      expect(direct.stdout).toBe('git-bash-ready');
      await expect(
        makeShellTool({ bashPath: TEST_BASH }).handler(
          bashArgs('printf "alpha\\nbeta\\n" | tail -n 1'),
          context(),
        ),
      ).resolves.toContain('beta');
    } finally {
      restorePrevious();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('puts the bundled ripgrep folder on PATH so a bare `rg` resolves', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-shell-rg-'));
    const restorePrevious = setWorkspaceFolders({ uri: vscode.Uri.file(dir) });
    fs.writeFileSync(path.join(dir, 'forge-probe-rg'), '#!/bin/sh\necho probe-rg-ran\n', {
      mode: 0o755,
    });
    try {
      await expect(
        makeShellTool({ bashPath: TEST_BASH, ripgrepDir: () => dir }).handler(
          bashArgs('forge-probe-rg'),
          context(),
        ),
      ).resolves.toContain('probe-rg-ran');
    } finally {
      restorePrevious();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('kills the process tree at timeout and on abort', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-shell-kill-'));
    const restorePrevious = setWorkspaceFolders({ uri: vscode.Uri.file(root) });
    // A native grandchild records its own OS pid. Windows used to kill bash
    // first, so taskkill /T found no tree and the grandchild kept running,
    // holding the cwd. (Background `&` jobs are out of reach either way: Git
    // Bash's fork emulation gives them a Windows parent that is not bash.)
    const sleeper = (file: string) =>
      bashArgs(
        `node -e "require('fs').writeFileSync('${file}', String(process.pid)); setInterval(() => {}, 1000)"`,
      );
    const alive = (pidFile: string): boolean => {
      const pid = Number(fs.readFileSync(path.join(root, pidFile), 'utf8').trim());
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
      }
    };
    const expectExited = (pidFile: string): Promise<void> =>
      vi.waitFor(() => expect(alive(pidFile)).toBe(false), { interval: 10, timeout: 3_000 });
    const pidWritten = async (pidFile: string): Promise<void> => {
      const file = path.join(root, pidFile);
      const isWritten = (): boolean => {
        try {
          return fs.readFileSync(file, 'utf8').trim() !== '';
        } catch {
          return false;
        }
      };
      if (isWritten()) return;
      await new Promise<void>((resolve, reject) => {
        const watcher = fs.watch(root, () => {
          if (!isWritten()) return;
          watcher.close();
          resolve();
        });
        watcher.once('error', (error) => {
          watcher.close();
          reject(error);
        });
        if (isWritten()) {
          watcher.close();
          resolve();
        }
      });
    };
    try {
      const tool = makeShellTool({ bashPath: TEST_BASH });
      vi.useFakeTimers();
      try {
        let timeoutComplete = false;
        let timeoutOutput: string | undefined;
        let timeoutFailure: unknown;
        const timeoutRun = tool
          .handler({ ...sleeper('timeout.pid'), timeout: 1000 }, context())
          .then(
            (output) => {
              timeoutOutput = expectText(output);
              timeoutComplete = true;
            },
            (error: unknown) => {
              timeoutFailure = error;
              timeoutComplete = true;
            },
          );
        await pidWritten('timeout.pid');
        await vi.advanceTimersByTimeAsync(1000);
        await vi.waitFor(() => expect(timeoutComplete).toBe(true), {
          interval: 10,
          timeout: 3_000,
        });
        await timeoutRun;
        expect(timeoutFailure).toBeUndefined();
        expect(timeoutOutput).toContain('timed out');
        expect(alive('timeout.pid')).toBe(false);
      } finally {
        vi.useRealTimers();
      }

      const abort = new AbortController();
      const running = tool.handler(sleeper('abort.pid'), context({ abortSignal: abort.signal }));
      await pidWritten('abort.pid');
      abort.abort();
      await expect(running).resolves.toContain('exit');
      await expectExited('abort.pid');
    } finally {
      restorePrevious();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 15_000);
});

describe('shell tool validation and PowerShell', () => {
  it('refuses missing pwsh with the install/config fix', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-shell-missing-'));
    const restorePrevious = setWorkspaceFolders({ uri: vscode.Uri.file(root) });
    try {
      await expect(
        makeShellTool({
          platform: 'win32',
          env: { PATH: '' },
          getConfig: () => pwshConfig,
        }).handler({ command: 'Get-Date' }, context()),
      ).rejects.toThrow(/Install PowerShell 7.*permissions\.exec\.shell: powershell/u);
    } finally {
      restorePrevious();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports a missing cwd before the pwsh missing-executable hint', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-shell-missing-cwd-'));
    const restorePrevious = setWorkspaceFolders({ uri: vscode.Uri.file(root) });
    try {
      await expect(
        makeShellTool({
          platform: 'win32',
          env: { PATH: '' },
          getConfig: () => pwshConfig,
        }).handler({ command: 'Get-Date', cwd: 'not-created' }, context()),
      ).rejects.toThrow(/cwd "not-created" does not exist/u);
    } finally {
      restorePrevious();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-Command', 'exit 0']).status !== 0)(
    'runs a pwsh pipeline and returns the native exit code',
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-shell-pwsh-'));
      const restorePrevious = setWorkspaceFolders({ uri: vscode.Uri.file(root) });
      try {
        const result = await makeShellTool({ getConfig: () => pwshConfig }).handler(
          { command: "Write-Output 'one','two' | Select-Object -Last 1; exit 7" },
          context(),
        );
        expect(result).toContain('two');
        expect(result).toMatch(/^exit 7 ·/u);
      } finally {
        restorePrevious();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    // A cold pwsh start passed 5 s on a loaded ubuntu runner; killed mid-start it
    // also left its .NET pipes in os.tmpdir() and tripped the temp guard.
    30_000,
  );

  it('validates notify_on_exit and wires a background shell invocation', async () => {
    const manager = new BackgroundExecutionManager();
    const start = vi
      .spyOn(manager, 'start')
      .mockResolvedValue({ id: 'exec-shell', status: 'running', pid: 22, startedAt: Date.now() });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-shell-background-'));
    const restorePrevious = setWorkspaceFolders({ uri: vscode.Uri.file(root) });
    try {
      const tool = makeShellTool({ manager, bashPath: TEST_BASH });
      await expect(
        tool.handler({ command: 'echo hi', notify_on_exit: true }, context()),
      ).rejects.toThrow('requires run_in_background=true');
      await expect(
        tool.handler(
          { ...bashArgs('echo hi'), run_in_background: true, notify_on_exit: true },
          context(),
        ),
      ).rejects.toThrow('requires a conversation');
      await expect(
        tool.handler(
          { ...bashArgs('echo hi'), run_in_background: true, notify_on_exit: true },
          context({ conversationId: 'chat' }),
        ),
      ).resolves.toContain('exec-shell');
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({
          notifyConversationId: 'chat',
          args: expect.arrayContaining(['-c', 'echo hi']),
        }),
      );
    } finally {
      // void: cleanup in the finally; its promise has nothing to assert.
      void manager.dispose();
      restorePrevious();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('arms the exit wake by default, opts out on false, and never arms a job run', async () => {
    const manager = new BackgroundExecutionManager();
    const start = vi
      .spyOn(manager, 'start')
      .mockResolvedValue({ id: 'exec-shell', status: 'running', pid: 22, startedAt: Date.now() });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-shell-wake-'));
    const restorePrevious = setWorkspaceFolders({ uri: vscode.Uri.file(root) });
    try {
      const tool = makeShellTool({ manager, bashPath: TEST_BASH });
      const mark = unattendedConversations.mark('job-chat', {
        jobId: 'job-1',
        jobName: 'morning check',
      });
      try {
        // No flag at all: the chat is armed, because an agent that forgets a
        // flag it cannot add later spent its rounds polling the job instead.
        await tool.handler(
          { ...bashArgs('echo hi'), run_in_background: true },
          context({ conversationId: 'chat' }),
        );
        expect(start.mock.calls[0]?.[0]).toMatchObject({ notifyConversationId: 'chat' });
        start.mockClear();
        await tool.handler(
          { ...bashArgs('echo hi'), run_in_background: true, notify_on_exit: false },
          context({ conversationId: 'chat' }),
        );
        expect(start.mock.calls[0]?.[0]).not.toHaveProperty('notifyConversationId');
        start.mockClear();
        // No conversation to wake: nothing is armed and nothing is an error.
        await tool.handler({ ...bashArgs('echo hi'), run_in_background: true }, context());
        expect(start.mock.calls[0]?.[0]).not.toHaveProperty('notifyConversationId');
        start.mockClear();
        // A job run keeps the opt-in default, so its RESULT: line is not
        // followed by an unscheduled turn that reports the same run again.
        await tool.handler(
          { ...bashArgs('echo hi'), run_in_background: true },
          context({ conversationId: 'job-chat' }),
        );
        expect(start.mock.calls[0]?.[0]).not.toHaveProperty('notifyConversationId');
      } finally {
        mark.dispose();
      }
    } finally {
      start.mockRestore();
      void manager.dispose();
      restorePrevious();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('default shell', () => {
  const described = (options: Parameters<typeof makeShellTool>[0]) =>
    makeShellTool(options).describe!().function.description;

  it('explains that relative command paths use cwd in both schemas', () => {
    const tool = makeShellTool({ platform: 'win32', bashPath: String.raw`C:\Git\bin\bash.exe` });
    const expected =
      'Workspace-relative or absolute working directory. When omitted, every call starts in the workspace root, so a command needs no leading cd there. Set it when the project is in a subfolder. Relative paths inside the command resolve from cwd.';
    const parameters = tool.definition.function.parameters as {
      properties: Record<string, { description?: string }>;
    };
    const describedParameters = tool.describe!().function.parameters as {
      properties: Record<string, { description?: string }>;
    };

    expect(parameters.properties['cwd']?.description).toBe(expected);
    expect(describedParameters.properties['cwd']?.description).toBe(expected);
  });

  it('is bash on Windows when Git Bash exists, and the description says so', () => {
    expect(described({ platform: 'win32', bashPath: String.raw`C:\Git\bin\bash.exe` })).toMatch(
      /^Run one command line in bash on Windows;/u,
    );
    expect(described({ platform: 'linux' })).toMatch(/^Run one command line in bash;/u);
  });

  it('names the shell parameter in Windows bash guidance', () => {
    expect(described({ platform: 'win32', bashPath: String.raw`C:\Git\bin\bash.exe` })).toBe(
      'Run one command line in bash on Windows; rg on PATH is the binary the files group tools grep_search and find_files use. ' +
        'Search or filter many files in ONE command (rg, globs, pipes), not one call per file. Destructive commands require approval; unsafe commands are refused.' +
        " A path the file tools refused as outside the workspace is the owner's call: never write it from here; report the exact edit instead." +
        ' bash\'s /tmp is not where Windows programs such as node look for /tmp: put scratch files in a workspace-relative directory. bash turns a lone /switch into a path (schtasks /query reaches schtasks as C:/Program Files/Git/query): for a Windows program taking /switches set "shell": "pwsh" on the call, or write //query. Run PowerShell by setting "shell": "pwsh", never powershell -Command inside bash: bash expands $variables first, and Git\'s usr/bin shadows System32 there (Start-Process notepad finds Git\'s notepad script, not notepad.exe). In a pipeline, give grep one pattern (grep -E \'a|b\'), not several -e flags: Git Bash aborts that grep with exit 134.' +
        ' Admin (UAC) prompts need the owner at the PC: elevate only for drivers, services, HKLM or Program Files; put every admin step in one script logging to the workspace or C:\\Users\\Public, never C:\\Windows\\Temp.',
    );
  });

  it('a configured shell wins and is named', () => {
    expect(
      described({
        platform: 'win32',
        bashPath: String.raw`C:\Git\bin\bash.exe`,
        getConfig: () => pwshConfig,
      }),
    ).toMatch(/^Run one command line in PowerShell 7 \(pwsh\) on Windows;/u);
  });
});

describe('withPathEntry', () => {
  it('appends once, keeps the existing PATH key, and ignores a missing folder', () => {
    const sep = path.delimiter;
    expect(withPathEntry({ Path: `a${sep}b` }, 'rg')).toEqual({ Path: `a${sep}b${sep}rg` });
    expect(withPathEntry({ PATH: `a${sep}rg` }, 'rg')).toEqual({ PATH: `a${sep}rg` });
    expect(withPathEntry({}, 'rg')).toEqual({ PATH: 'rg' });
    const env = { PATH: 'a' };
    expect(withPathEntry(env, undefined)).toBe(env);
  });

  it('prepend moves the folder first, so Git Bash beats the System32 WSL launcher', () => {
    const sep = path.delimiter;
    expect(withPathEntry({ Path: `sys${sep}git` }, 'git', 'prepend')).toEqual({
      Path: `git${sep}sys`,
    });
    const first = { PATH: `git${sep}sys` };
    expect(withPathEntry(first, 'git', 'prepend')).toBe(first);
  });

  it('posixIdioms names bash-isms by whole token, as smoke item 4 wrote them', () => {
    expect(posixIdioms('cd logs && rg -i "dead" *.log | wc -l')).toEqual([
      'rg with a bare glob',
      'wc',
    ]);
    expect(posixIdioms("rg -o 'x' . | sort | uniq -c | sort -rn")).toEqual(['uniq', 'sort -rn']);
    expect(posixIdioms('for f in logs/a.log logs/b.log; do printf "%s" "$f"; done')).toEqual([
      'a for … in loop',
    ]);
    expect(posixIdioms('Get-ChildItem *.log | Sort-Object Length')).toEqual([]);
    expect(posixIdioms('rg "a*b" src')).toEqual([]);
    expect(posixIdioms('git headroom')).toEqual([]);
  });

  it('gitBashDir takes the configured bash folder', () => {
    expect(gitBashDir({ bashPath: String.raw`C:\Git\bin\bash.exe` })).toBe(String.raw`C:\Git\bin`);
  });
});

describe('the exit 134 note', () => {
  it('keeps the captured output and says it may be partial', () => {
    const result = formatResult(134, 0.5, false, 'a.ts\nb.ts\n');
    expect(result).toContain('exit 134 · 0.5 s');
    expect(result).toContain('a.ts');
    expect(result).toContain('SIGABRT');
    expect(result).toContain('find_files / grep_search');
  });

  it('adds no note to a clean exit or another code', () => {
    expect(formatResult(0, 0.1, false, 'ok')).not.toContain('SIGABRT');
    expect(formatResult(1, 0.1, false, 'nope')).not.toContain('SIGABRT');
  });
});

describe.skipIf(!TEST_BASH)('the exit 134 note from the real foreground handler', () => {
  it('reaches the agent result, not only the formatter', async () => {
    // The command that aborts is what the tool sees; the note must reach the
    // result the agent reads, with the output that did print kept above it.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-shell-134-'));
    const restorePrevious = setWorkspaceFolders({ uri: vscode.Uri.file(root) });
    try {
      const result = await makeShellTool({ bashPath: TEST_BASH! }).handler(
        bashArgs('echo listing-line; exit 134'),
        context(),
      );
      expect(result).toContain('listing-line');
      expect(result).toContain('SIGABRT');
      expect(result).toContain('find_files / grep_search');
    } finally {
      restorePrevious();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!TEST_BASH)('the exit 134 note in a background wake', () => {
  it('reaches the notice a finished background job routes', () => {
    // Background exits do not pass through formatResult, so the wake text is
    // built by the notice formatter; without the note here the answer to a
    // 134 exit is lost exactly where it matters most (a long run).
    const routed: string[] = [];
    deliverBackgroundExitNotice(
      {
        id: 'exec-134',
        conversationId: 'conv-134',
        command: 'bash',
        args: ['--c', 'ls | head'],
        status: 'failed',
        exitCode: 134,
        error: undefined,
        durationMs: 65_000,
        stdoutTail: 'a.ts\nb.ts\n',
        stderrTail: '',
      },
      () => true,
      (text) => routed.push(text),
      () => undefined,
    );
    expect(routed[0]).toContain('a.ts');
    expect(routed[0]).toContain('SIGABRT');
    expect(routed[0]).toContain('find_files / grep_search');
  });

  it('adds no note to a background exit with another code', () => {
    const routed: string[] = [];
    deliverBackgroundExitNotice(
      {
        id: 'exec-1',
        conversationId: 'conv-1',
        command: 'bash',
        args: ['--c', 'false'],
        status: 'failed',
        exitCode: 1,
        error: undefined,
        durationMs: 1_000,
        stdoutTail: '',
        stderrTail: '',
      },
      () => true,
      (text) => routed.push(text),
      () => undefined,
    );
    expect(routed[0]).not.toContain('SIGABRT');
  });
});

describe.skipIf(!TEST_BASH || process.platform !== 'win32')(
  'the Git Bash lookup is cached per shell tool instance',
  () => {
    it('a missing Git is probed again on the next call; a found bash.exe is cached; a vanished one is looked up again', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-shell-cache-'));
      const restorePrevious = setWorkspaceFolders({ uri: vscode.Uri.file(root) });
      // TEST_BASH is `<Git>\bin\bash.exe`; the probe reports `<Git>\cmd\git.exe`,
      // which resolveGitBash maps back to the same bash.exe.
      const gitRoot = path.win32.dirname(path.win32.dirname(TEST_BASH!));
      let installed = false;
      let bashGone = false;
      const which = vi.fn((program: string) =>
        installed && program === 'git.exe' ? [path.win32.join(gitRoot, 'cmd', 'git.exe')] : [],
      );
      const bashProbe: RunnerProbe = {
        which,
        exists: (candidate) => installed && !bashGone && fs.existsSync(candidate),
      };
      // No standard Git folder in this env: the Git on this machine's Program Files
      // would be found without a probe, and the count below is the PATH probe's.
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ProgramW6432: '',
        ProgramFiles: '',
        LOCALAPPDATA: '',
      };
      try {
        const tool = makeShellTool({ bashProbe, env });
        // Git not installed yet: the failed probe is not cached.
        await expect(tool.handler(bashArgs('printf "none"'), context())).rejects.toThrow(
          'Git Bash was not found',
        );
        expect(which).toHaveBeenCalledTimes(1);

        // Git installed mid-session: the next call finds it without a reload.
        installed = true;
        await expect(tool.handler(bashArgs('printf "one"'), context())).resolves.toContain('one');
        expect(which).toHaveBeenCalledTimes(2);

        // The found bash.exe is cached: no further probe.
        await expect(tool.handler(bashArgs('printf "two"'), context())).resolves.toContain('two');
        expect(which).toHaveBeenCalledTimes(2);

        // bash.exe removed: looked up again, and nothing is found.
        bashGone = true;
        await expect(tool.handler(bashArgs('printf "three"'), context())).rejects.toThrow(
          'Git Bash was not found',
        );
        expect(which).toHaveBeenCalledTimes(3);
      } finally {
        restorePrevious();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  },
);
