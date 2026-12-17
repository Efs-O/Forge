import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'child_process';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildWhisperArgs, type WhisperCppOptions } from '../../src/voice/WhisperCppRunner';

/**
 * The failure-message tests below need spawn outcomes the real programs cannot
 * produce on demand -- a start failure, a hang -- and Node's post-CVE-2024-27980
 * rule throws EINVAL on a .cmd/.bat fake spawned without a shell, so the fake
 * child is driven through this mocked seam instead. `mode` defaults to
 * passthrough: every other test in the file keeps the real spawn.
 */
const spawnPlan = vi.hoisted(() => ({
  mode: 'passthrough' as 'passthrough' | 'exit' | 'startError' | 'hang',
  code: 0,
  stderrText: '',
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const spawn = (
    command: string,
    args?: readonly string[],
    options?: SpawnOptionsWithoutStdio,
  ): ChildProcessWithoutNullStreams => {
    if (spawnPlan.mode === 'passthrough') return actual.spawn(command, args, options);
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
      kill(): boolean;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      // Real Node delivers close only after kill returns; emitting it inside
      // the timeout callback would race that callback's own finish() and let
      // the close handler settle first. One tick later is the real order.
      if (spawnPlan.mode === 'hang') queueMicrotask(() => child.emit('close', null));
      return true;
    };
    // queueMicrotask, not a synchronous emit: the runner attaches its handlers
    // only after spawn() returns, so the scripted outcome must land a tick later.
    if (spawnPlan.mode === 'exit') {
      queueMicrotask(() => {
        child.stderr.write(spawnPlan.stderrText);
        child.emit('close', spawnPlan.code);
      });
    } else if (spawnPlan.mode === 'startError') {
      queueMicrotask(() => child.emit('error', new Error('fake spawn failure')));
    }
    return child as unknown as ChildProcessWithoutNullStreams;
  };
  return { ...actual, spawn: spawn as unknown as typeof actual.spawn };
});

/**
 * Covers the `voice.compute:` flag mapping.
 *
 * Worth a test despite being a flag table: a wrong `-dev` produces a perfectly
 * correct transcript off the wrong card, so nothing downstream can catch it. The
 * argv is the only observable.
 */

const base: WhisperCppOptions = { binary: 'whisper-cli.exe', model: 'ggml-large-v3.bin' };
const args = (options: Partial<WhisperCppOptions>): string[] =>
  buildWhisperArgs({ ...base, ...options }, 'audio.wav', { language: 'auto' });

describe('buildWhisperArgs', () => {
  it('sends only model, audio, language and quiet flags when nothing is configured', () => {
    expect(args({})).toEqual([
      '-m',
      'ggml-large-v3.bin',
      '-f',
      'audio.wav',
      '-l',
      'auto',
      '-np',
      '-nt',
    ]);
  });

  it('pins a GPU ordinal with -dev', () => {
    expect(args({ gpuDevice: 1 })).toContain('-dev');
    expect(args({ gpuDevice: 1 })).toEqual(expect.arrayContaining(['-dev', '1']));
  });

  it('accepts device 0, which is falsy but a real ordinal', () => {
    expect(args({ gpuDevice: 0 })).toEqual(expect.arrayContaining(['-dev', '0']));
  });

  it('forces CPU with -ng', () => {
    expect(args({ useGpu: false })).toContain('-ng');
  });

  it('never sends -dev alongside -ng', () => {
    const cpu = args({ useGpu: false, gpuDevice: 1 });
    expect(cpu).toContain('-ng');
    expect(cpu).not.toContain('-dev');
  });

  it('still pins the device when gpu is explicitly true', () => {
    expect(args({ useGpu: true, gpuDevice: 2 })).toEqual(expect.arrayContaining(['-dev', '2']));
  });

  it('maps threads, beam size and flash attention', () => {
    const tuned = args({ threads: 8, beamSize: 1, flashAttn: false });
    expect(tuned).toEqual(expect.arrayContaining(['-t', '8', '-bs', '1', '-nfa']));
    expect(tuned).not.toContain('-fa');
  });

  it('sends -fa when flash attention is explicitly on', () => {
    expect(args({ flashAttn: true })).toContain('-fa');
  });

  it('keeps the bias prompt last so a truncated argv loses it first', () => {
    const withPrompt = buildWhisperArgs({ ...base, gpuDevice: 1 }, 'audio.wav', {
      language: 'el',
      initialPrompt: 'VRAM, CUDA',
    });
    expect(withPrompt.slice(-2)).toEqual(['--prompt', 'VRAM, CUDA']);
    expect(withPrompt).toEqual(expect.arrayContaining(['-l', 'el']));
  });
});

describe('buildWhisperArgs (parakeet-cli)', () => {
  const parakeet: WhisperCppOptions = {
    binary: 'parakeet-cli.exe',
    model: 'ggml-parakeet-tdt-0.6b-v3.bin',
  };

  it('sends only the flags parakeet-cli accepts, even with every option set', () => {
    // -l, -nt, -bs, -fa and --prompt are dropped: parakeet-cli prints its help
    // and exits 0 with no transcript if it sees a flag it does not know.
    const argv = buildWhisperArgs(
      { ...parakeet, gpuDevice: 2, threads: 4, beamSize: 5, flashAttn: true },
      'audio.wav',
      { language: 'el', initialPrompt: 'VRAM, CUDA' },
    );
    expect(argv).toEqual([
      '-m',
      'ggml-parakeet-tdt-0.6b-v3.bin',
      '-f',
      'audio.wav',
      '-np',
      '-dev',
      '2',
      '-t',
      '4',
    ]);
  });

  it('forces CPU with -ng and drops -dev, same rule as whisper-cli', () => {
    const argv = buildWhisperArgs(
      { ...parakeet, useGpu: false, gpuDevice: 1, threads: 4 },
      'audio.wav',
      { language: 'auto' },
    );
    expect(argv).toEqual([
      '-m',
      'ggml-parakeet-tdt-0.6b-v3.bin',
      '-f',
      'audio.wav',
      '-np',
      '-ng',
      '-t',
      '4',
    ]);
  });

  it('matches a Windows path with backslashes and any case, with or without .exe', () => {
    const expected = ['-m', 'ggml-parakeet-tdt-0.6b-v3.bin', '-f', 'audio.wav', '-np'];
    const opts = { language: 'auto' };
    expect(
      buildWhisperArgs(
        {
          ...parakeet,
          binary: 'N:\\AI\\Tools\\whisper.cpp\\build\\bin\\Release\\Parakeet-CLI.EXE',
        },
        'audio.wav',
        opts,
      ),
    ).toEqual(expected);
    expect(
      buildWhisperArgs(
        { ...parakeet, binary: 'N:\\AI\\Tools\\whisper.cpp\\build\\bin\\Release\\parakeet-cli' },
        'audio.wav',
        opts,
      ),
    ).toEqual(expected);
  });

  it('leaves whisper-cli arguments byte-identical with every option set', () => {
    const argv = buildWhisperArgs(
      {
        binary: 'whisper-cli.exe',
        model: 'ggml-large-v3.bin',
        gpuDevice: 2,
        threads: 8,
        beamSize: 5,
        flashAttn: true,
      },
      'audio.wav',
      { language: 'el', initialPrompt: 'VRAM, CUDA' },
    );
    expect(argv).toEqual([
      '-m',
      'ggml-large-v3.bin',
      '-f',
      'audio.wav',
      '-l',
      'el',
      '-np',
      '-nt',
      '-dev',
      '2',
      '-t',
      '8',
      '-bs',
      '5',
      '-fa',
      '--prompt',
      'VRAM, CUDA',
    ]);
  });
});

// File-level, not inside one describe: the mock's plan outlives a test, so a
// 'hang' left by the timeout test would hand the real-spawn decoding tests below a
// child that never closes (they run only off Windows, so CI on Linux and macOS
// timed out at 40 s while the Windows run passed).
beforeEach(() => {
  spawnPlan.mode = 'passthrough';
  spawnPlan.code = 0;
  spawnPlan.stderrText = '';
});

describe('WhisperCppRunner failure messages name the real program', () => {
  // assertReadable checks both paths before the spawn, so the fake binary and
  // model only need to exist; the scripted child never reads them.
  async function messageFor(binaryName: string, timeoutMs?: number): Promise<string> {
    const fs = await import('fs');
    const os = await import('os');
    const path = await import('path');
    const { WhisperCppRunner } = await import('../../src/voice/WhisperCppRunner');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-parakeet-msg-'));
    try {
      const binary = path.join(dir, binaryName);
      fs.writeFileSync(binary, '');
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, '');
      const runner = new WhisperCppRunner({ binary, model, timeoutMs });
      try {
        await runner.transcribe(path.join(dir, 'a.wav'), { language: 'en' });
        return '<resolved>';
      } catch (error) {
        return (error as Error).message;
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('an exit-code failure names the program that ran', async () => {
    spawnPlan.mode = 'exit';
    spawnPlan.code = 3;
    spawnPlan.stderrText = 'boom\n';
    const parakeet = await messageFor('parakeet-cli.exe');
    expect(parakeet).toContain('parakeet-cli exited 3: boom');
    expect(parakeet).not.toContain('whisper-cli');
    expect(await messageFor('whisper-cli.exe')).toContain('whisper-cli exited 3: boom');
  });

  it('a start failure names parakeet-cli too', async () => {
    spawnPlan.mode = 'startError';
    const failure = await messageFor('parakeet-cli.exe');
    expect(failure).toContain('parakeet-cli failed to start');
    expect(failure).not.toContain('whisper-cli');
  });

  it('a timeout names parakeet-cli too', async () => {
    spawnPlan.mode = 'hang';
    const failure = await messageFor('parakeet-cli.exe', 150);
    expect(failure).toContain('parakeet-cli exceeded 150 ms');
    expect(failure).not.toContain('whisper-cli');
  });
});

describe('WhisperCppRunner output decoding', () => {
  // A chunk boundary inside a two-byte Greek letter used to decode as U+FFFD.
  it.runIf(process.platform !== 'win32')(
    'keeps a multi-byte character split across chunks',
    async () => {
      const fs = await import('fs');
      const os = await import('os');
      const path = await import('path');
      const { WhisperCppRunner } = await import('../../src/voice/WhisperCppRunner');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-whisper-'));
      try {
        const binary = path.join(dir, 'whisper-cli');
        const bytes = [...Buffer.from('Καλημέρα\n', 'utf8')];
        fs.writeFileSync(
          binary,
          `#!${process.execPath}\n` +
            `const b = Buffer.from(${JSON.stringify(bytes)});\n` +
            `process.stdout.write(b.subarray(0, 1));\n` +
            `setTimeout(() => process.stdout.write(b.subarray(1)), 50);\n`,
          { mode: 0o755 },
        );
        const model = path.join(dir, 'ggml.bin');
        fs.writeFileSync(model, '');
        const runner = new WhisperCppRunner({ binary, model });
        const result = await runner.transcribe(path.join(dir, 'a.wav'), { language: 'el' });
        expect(result.text).toBe('Καλημέρα');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // whisper-cli prints one segment per line; a word the decoder split mid-way
  // arrives with NO leading space on its continuation line. The old per-line
  // trim+join threw that signal away, so the sidebar saw "τι συμβαίν ει.".
  // runIf: Windows cannot spawn a shebanged script file (EINVAL), same as the
  // decoding test above; the join itself is covered cross-platform in
  // TranscriptAcceptance.test.ts.
  it.runIf(process.platform !== 'win32')(
    'glues a mid-word split across stdout lines and chunks',
    async () => {
      const fs = await import('fs');
      const os = await import('os');
      const path = await import('path');
      const { WhisperCppRunner } = await import('../../src/voice/WhisperCppRunner');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-whisper-join-'));
      try {
        const binary = path.join(dir, 'whisper-cli');
        const raw = ' Okay, it is bad. Until I say so\n.\n Are you saving? next\n retrain.\n';
        const firstLine = Buffer.byteLength(' Okay, it is bad. Until I say so\n', 'utf8');
        const bytes = [...Buffer.from(raw, 'utf8')];
        // Two writes with a pause between: the chunk boundary lands right after
        // the first line break, like whisper flushing per segment.
        fs.writeFileSync(
          binary,
          `#!${process.execPath}\n` +
            `const b = Buffer.from(${JSON.stringify(bytes)});\n` +
            `process.stdout.write(b.subarray(0, ${firstLine}));\n` +
            `setTimeout(() => process.stdout.write(b.subarray(${firstLine})), 30);\n`,
          { mode: 0o755 },
        );
        const model = path.join(dir, 'ggml.bin');
        fs.writeFileSync(model, '');
        const runner = new WhisperCppRunner({ binary, model });
        const result = await runner.transcribe(path.join(dir, 'a.wav'), { language: 'en' });
        expect(result.text).toBe('Okay, it is bad. Until I say so. Are you saving? next retrain.');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('WhisperCppRunner biasPromptUsed follows the flag actually sent', () => {
  beforeEach(() => {
    // The scripted child exits 0 with no output: the transcript resolves empty
    // and the field under test is the only thing observed (BL-106).
    spawnPlan.mode = 'exit';
    spawnPlan.code = 0;
    spawnPlan.stderrText = '';
  });

  async function biasPromptUsedFor(binaryName: string): Promise<boolean> {
    const fs = await import('fs');
    const os = await import('os');
    const path = await import('path');
    const { WhisperCppRunner } = await import('../../src/voice/WhisperCppRunner');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-bias-used-'));
    try {
      const binary = path.join(dir, binaryName);
      fs.writeFileSync(binary, '');
      const model = path.join(dir, 'ggml.bin');
      fs.writeFileSync(model, '');
      const runner = new WhisperCppRunner({ binary, model });
      const result = await runner.transcribe(path.join(dir, 'a.wav'), {
        language: 'en',
        initialPrompt: 'VRAM, CUDA',
      });
      return result.biasPromptUsed;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('is false for parakeet-cli, which never receives --prompt', async () => {
    expect(await biasPromptUsedFor('parakeet-cli.exe')).toBe(false);
  });

  it('is true for whisper-cli, which does receive --prompt', async () => {
    expect(await biasPromptUsedFor('whisper-cli.exe')).toBe(true);
  });
});
