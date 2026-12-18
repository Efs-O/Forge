/**
 * Stub-runner wiring for the Git Bash `grep` abort retry (plan 2026-12-18
 * rev 5, Fix 1): `runShellForeground` retries a foreground bash `read_only`
 * exit-134 command once with its grep patterns merged, and nothing else.
 */
import { describe, expect, it, vi } from 'vitest';

const spawned: Array<{ command: string; args: string[] }> = [];
const optionSets: Array<{ timeoutMs: number; signal?: AbortSignal | undefined }> = [];
let codes: Array<number | null> = [];

vi.mock('../../src/tools/execHelpers', () => ({
  runShellInForeground: async (
    command: string,
    args: string[],
    options: { timeoutMs: number; signal?: AbortSignal | undefined },
    output: { append: (chunk: string) => void },
  ) => {
    spawned.push({ command, args: [...args] });
    optionSets.push({ timeoutMs: options.timeoutMs, signal: options.signal });
    const code = codes.shift() ?? null;
    output.append(`attempt:${args[args.length - 1] ?? ''}\n`);
    return { code, timedOut: false, seconds: 0.1 };
  },
}));

import { TurnEvidence } from '../../src/agent/turnEvidence';
import type { ShellClassification } from '../../src/tools/shellPolicy';
import { runShellForeground } from '../../src/tools/shellToolRun';

const READ_ONLY: ShellClassification = { classification: 'read_only' };

function run(
  command: string,
  overrides: {
    shell?: 'bash' | 'pwsh';
    classified?: ShellClassification;
    cwd?: string;
    abortSignal?: AbortSignal;
  } = {},
) {
  spawned.length = 0;
  optionSets.length = 0;
  const evidence = new TurnEvidence();
  const shell = overrides.shell ?? 'bash';
  return runShellForeground({
    resolved: { command: 'C:\\Git\\bin\\bash.exe', args: ['--noprofile', '--norc', '-c', command] },
    cwd: overrides.cwd ?? process.cwd(),
    cwdNote: undefined,
    timeout: 5_000,
    env: {},
    context: {
      beforeMutate: () => {},
      turnEvidence: evidence,
      ...(overrides.abortSignal ? { abortSignal: overrides.abortSignal } : {}),
    },
    classified: overrides.classified ?? READ_ONLY,
    shell,
    command,
  }).then((text) => ({ text, spawned: [...spawned], evidence }));
}

describe('runShellForeground: retrying a grep abort once', () => {
  it('134 then success reports the success and logs the retried command once', async () => {
    codes = [134, 0];
    const command = 'ls | grep -i -e alpha -e beta';
    const { text, spawned: calls, evidence } = await run(command);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.args.at(-1)).toBe("ls | grep -i -E -e 'alpha|beta'");
    expect(text).toMatch(/^exit 0 /u);
    expect(text).not.toContain('SIGABRT');
    expect(evidence.commandsRun).toHaveLength(1);
    expect(evidence.commandsRun[0]?.command).toBe("ls | grep -i -E -e 'alpha|beta'");
  });

  it('134 twice returns the original result plus the SIGABRT note and logs once', async () => {
    codes = [134, 134];
    const command = 'ls | grep -i -e alpha -e beta';
    const { text, spawned: calls, evidence } = await run(command);
    expect(calls).toHaveLength(2);
    expect(text).toMatch(/^exit 134 /u);
    expect(text).toContain('exit 134 is SIGABRT');
    expect(text).toContain(command);
    expect(evidence.commandsRun).toHaveLength(1);
    expect(evidence.commandsRun[0]?.command).toBe(command);
  });

  it.each([
    'awk -f side.awk | grep -i -e a -e b',
    'awk --file s.awk | grep -i -e a -e b',
    'awk -i s.awk | grep -i -e a -e b',
    'sed -f 1p | grep -i -e a -e b',
    'file -C -m m.magic | grep -i -e a -e b',
    'sort --compress-program=gzip | grep -i -e a -e b',
  ])('runs a non-allowlisted side effect ONCE (no retry): %s', async (command) => {
    codes = [134, 0];
    const { text, spawned: calls } = await run(command);
    expect(calls).toHaveLength(1);
    expect(text).toMatch(/^exit 134 /u);
  });

  it('retries ls | grep -i -e a -e b', async () => {
    codes = [134, 0];
    const { spawned: calls, text } = await run('ls | grep -i -e a -e b');
    expect(calls).toHaveLength(2);
    expect(text).toMatch(/^exit 0 /u);
  });

  it('does not retry a command classification of normal or a pwsh command', async () => {
    codes = [134, 0];
    const normal = await run('ls | grep -i -e a -e b', {
      classified: { classification: 'normal' },
    });
    expect(normal.spawned).toHaveLength(1);
    expect(normal.text).toMatch(/^exit 134 /u);

    codes = [134, 0];
    const pwsh = await run('ls | grep -i -e a -e b', { shell: 'pwsh' });
    expect(pwsh.spawned).toHaveLength(1);
    expect(pwsh.text).toMatch(/^exit 134 /u);
  });

  it('does not retry a non-134 exit', async () => {
    codes = [0];
    const { spawned: calls, text } = await run('ls | grep -i -e a -e b');
    expect(calls).toHaveLength(1);
    expect(text).toMatch(/^exit 0 /u);
  });

  it('does not retry a null-code first attempt (timed out or aborted)', async () => {
    codes = [null];
    const { spawned: calls, text } = await run('ls | grep -i -e a -e b');
    expect(calls).toHaveLength(1);
    expect(text).toMatch(/^exit null /u);
    expect(text).not.toContain('SIGABRT');
  });

  it('a retry cut short by a null code reports the retry result, not the original 134', async () => {
    codes = [134, null];
    const command = 'ls | grep -i -e alpha -e beta';
    const { text, spawned: calls, evidence } = await run(command);
    expect(calls).toHaveLength(2);
    expect(text).toMatch(/^exit null /u);
    expect(text).not.toContain('SIGABRT');
    expect(evidence.commandsRun).toHaveLength(1);
    expect(evidence.commandsRun[0]?.command).toBe("ls | grep -i -E -e 'alpha|beta'");
  });

  it('the retry spawn carries the same timeout and abort signal as the first', async () => {
    codes = [134, 0];
    const controller = new AbortController();
    const { spawned: calls } = await run('ls | grep -i -e a -e b', {
      abortSignal: controller.signal,
    });
    expect(calls).toHaveLength(2);
    expect(optionSets).toHaveLength(2);
    expect(optionSets[0]?.timeoutMs).toBe(5_000);
    expect(optionSets[1]?.timeoutMs).toBe(5_000);
    expect(optionSets[0]?.signal).toBe(controller.signal);
    expect(optionSets[1]?.signal).toBe(controller.signal);
  });

  it('a redirect command is refused by the transformer, so it runs once', async () => {
    codes = [134, 0];
    // read_only would not normally carry a redirect, but the transformer's null
    // must hold even when the classification is forced to read_only.
    const { spawned: calls } = await run('grep -i -e a -e b d.txt > out.txt');
    expect(calls).toHaveLength(1);
  });
});
