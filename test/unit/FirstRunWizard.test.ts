/**
 * The fallback wizard's data-checked parts: the one model pick (the order the
 * user sees models in, and that a source which found nothing still leaves the
 * two hand-written ways in), and the wrong-llama.cpp-binary guards of
 * `llamaBinaryCheck.ts`, which are pure so they are driven here without VS
 * Code. Everything else in `FirstRunWizard.ts` is VS Code UI, not driven here.
 */
import { describe, expect, it } from 'vitest';
import { modelPickItems } from '../../src/sidebar/FirstRunWizard';
import {
  checkLlamaServerHelp,
  verifyLlamaServerBinary,
  wrongLlamaBinaryHint,
} from '../../src/sidebar/llamaBinaryCheck';
import type { GgufCandidate } from '../../src/backend/GgufScanner';

const gguf = (modelName: string, sizeBytes: number): GgufCandidate => ({
  ggufPath: `C:/models/${modelName}.gguf`,
  modelName,
  sizeBytes,
  familyHint: 'unknown',
});

describe('modelPickItems', () => {
  it('lists every GGUF, then every Ollama tag, then the two hand-written ways in', () => {
    const items = modelPickItems([gguf('alpha', 12e9), gguf('beta', 8e9)], ['gemma4:e4b']);
    expect(items.map((item) => item.label)).toEqual([
      'alpha',
      'beta',
      'gemma4:e4b',
      'Browse for a GGUF file…',
      'Type an Ollama model name…',
    ]);
    expect(items.map((item) => item.description)).toEqual([
      '12.0 GB · llama.cpp · unknown',
      '8.0 GB · llama.cpp · unknown',
      'Ollama',
      'llama.cpp',
      'Ollama',
    ]);
    expect(items.map((item) => item.pick.kind)).toEqual([
      'gguf',
      'gguf',
      'ollama',
      'browse-gguf',
      'type-ollama',
    ]);
  });

  it('offers exactly the two hand-written ways when nothing was found', () => {
    expect(modelPickItems([], [])).toEqual([
      {
        label: 'Browse for a GGUF file…',
        description: 'llama.cpp',
        pick: { kind: 'browse-gguf' },
      },
      {
        label: 'Type an Ollama model name…',
        description: 'Ollama',
        pick: { kind: 'type-ollama' },
      },
    ]);
  });

  it('caps the GGUF list at ten and keeps the two ways in', () => {
    const twelve = Array.from({ length: 12 }, (_, index) =>
      gguf(`model${index}`, 1_000_000_000 * (12 - index)),
    );
    const items = modelPickItems(twelve, []);
    expect(items.filter((item) => item.pick.kind === 'gguf')).toHaveLength(10);
    expect(items).toHaveLength(12);
  });
});

describe('wrongLlamaBinaryHint', () => {
  const noneFound = (): boolean => false;

  it('flags every known non-server llama.cpp executable', () => {
    for (const name of [
      'llama',
      'llama.exe',
      'llama-cli',
      'llama-cli.exe',
      'llama-run',
      'llama-run.exe',
      'llama-bench',
      'llama-bench.exe',
      'llama-quantize',
      'llama-quantize.exe',
    ]) {
      const hint = wrongLlamaBinaryHint(`C:\\Programs\\llama\\${name}`, noneFound);
      expect(hint, name).not.toBeNull();
      expect(hint?.message).toContain(name);
      expect(hint?.message).toContain('is not llama-server');
    }
  });

  it('reads POSIX paths and bare names, case-insensitively', () => {
    const posix = wrongLlamaBinaryHint('/opt/llama.cpp/build/bin/LLAMA-CLI.EXE', noneFound);
    expect(posix?.message).toContain('LLAMA-CLI.EXE');
    expect(wrongLlamaBinaryHint('llama.exe', noneFound)?.message).toContain('llama.exe');
  });

  it('offers the sibling llama-server beside the pick, preferring the matching extension', () => {
    const tried: string[] = [];
    const hint = wrongLlamaBinaryHint('C:\\Programs\\llama\\llama.exe', (candidate) => {
      tried.push(candidate);
      return candidate === 'C:\\Programs\\llama\\llama-server.exe';
    });
    expect(tried[0]).toBe('C:\\Programs\\llama\\llama-server.exe');
    expect(hint?.siblingPath).toBe('C:\\Programs\\llama\\llama-server.exe');
    expect(hint?.message).toContain('C:\\Programs\\llama\\llama-server.exe');
  });

  it('falls back to the extensionless sibling when only that one exists', () => {
    const hint = wrongLlamaBinaryHint(
      '/opt/llama/bin/llama.exe',
      (candidate) => candidate === '/opt/llama/bin/llama-server',
    );
    expect(hint?.siblingPath).toBe('/opt/llama/bin/llama-server');
  });

  it('tries the extensionless sibling first for an extensionless pick', () => {
    const tried: string[] = [];
    wrongLlamaBinaryHint('C:\\Programs\\llama\\llama-cli', (candidate) => {
      tried.push(candidate);
      return candidate === 'C:\\Programs\\llama\\llama-server';
    });
    expect(tried[0]).toBe('C:\\Programs\\llama\\llama-server');
  });

  it('omits siblingPath when no sibling exists', () => {
    const hint = wrongLlamaBinaryHint('C:\\Programs\\llama\\llama.exe', noneFound);
    expect(hint?.siblingPath).toBeUndefined();
    expect(Object.keys(hint ?? {})).toEqual(['message']);
    expect(hint?.message).toContain('llama.exe');
  });

  it('returns null for the real server and for custom fork names', () => {
    for (const name of [
      'llama-server',
      'llama-server.exe',
      'ik-llama-server.exe',
      'my-server',
      'my-server.exe',
    ]) {
      expect(
        wrongLlamaBinaryHint(`C:\\Programs\\llama\\${name}`, () => true),
        name,
      ).toBeNull();
    }
    expect(wrongLlamaBinaryHint('/opt/llama/bin/llama-server', () => true)).toBeNull();
  });
});

describe('checkLlamaServerHelp', () => {
  const SERVER_HELP = [
    'usage: llama-server [options]',
    'options:',
    '  -h, --host ip     IP address to listen on',
    '  -p, --port port   port to listen',
  ].join('\n');

  it('accepts help output that carries both --host and --port', () => {
    expect(checkLlamaServerHelp(SERVER_HELP, 'C:\\Programs\\llama\\llama-server.exe')).toBeNull();
  });

  it('rejects help missing --port, naming the binary', () => {
    const help = '  -h, --host ip\n  -m, --model F';
    expect(checkLlamaServerHelp(help, 'C:\\Programs\\llama\\llama.exe')).toBe(
      'llama.exe does not look like llama-server (missing --host/--port in --help). ' +
        'Pick llama-server.exe (or llama-server on Linux/macOS), not llama.exe or llama-cli.',
    );
  });

  it('rejects help missing --host', () => {
    const help = '  -p, --port port\n  -m, --model F';
    expect(checkLlamaServerHelp(help, '/opt/llama/bin/llama-cli')).toBe(
      'llama-cli does not look like llama-server (missing --host/--port in --help). ' +
        'Pick llama-server.exe (or llama-server on Linux/macOS), not llama.exe or llama-cli.',
    );
  });

  it('rejects help that carries neither', () => {
    const problem = checkLlamaServerHelp('version 6.0.0', 'llama');
    expect(problem).toContain('llama does not look like llama-server');
  });

  it('rejects a fork flag that merely starts with --host or --port', () => {
    expect(
      checkLlamaServerHelp('--host-only --port-mcast', 'C:\\Programs\\llama\\llama.exe'),
    ).toContain('llama.exe does not look like llama-server');
  });
});

describe('verifyLlamaServerBinary', () => {
  const BIN = 'C:\\Programs\\llama\\llama.exe';

  it('stops at a failing --version and never runs --help', async () => {
    const ran: string[] = [];
    const exec = async (_cmd: string, args: string[]) => {
      ran.push(args[0]);
      return { code: 1, stdout: '', stderr: 'version boom' };
    };
    const verdict = await verifyLlamaServerBinary(BIN, exec);
    expect(verdict).toEqual({ ok: false, reason: 'version boom' });
    expect(ran).toEqual(['--version']);
  });

  it('fails when --help lacks the server flags, naming the binary', async () => {
    const exec = async (_cmd: string, args: string[]) =>
      args[0] === '--version'
        ? { code: 0, stdout: 'version 6.0', stderr: '' }
        : { code: 0, stdout: '  -p, --port port', stderr: '' };
    const verdict = await verifyLlamaServerBinary(BIN, exec);
    expect(verdict).toEqual({
      ok: false,
      reason:
        'llama.exe does not look like llama-server (missing --host/--port in --help). ' +
        'Pick llama-server.exe (or llama-server on Linux/macOS), not llama.exe or llama-cli.',
    });
  });

  it('fails when --help exits non-zero', async () => {
    const exec = async (_cmd: string, args: string[]) =>
      args[0] === '--version'
        ? { code: 0, stdout: 'version 6.0', stderr: '' }
        : { code: 2, stdout: '', stderr: 'help boom' };
    const verdict = await verifyLlamaServerBinary(BIN, exec);
    expect(verdict).toEqual({ ok: false, reason: 'help boom' });
  });

  it('passes when both probes answer like the server', async () => {
    const ran: string[] = [];
    const exec = async (_cmd: string, args: string[]) => {
      ran.push(args[0]);
      return args[0] === '--version'
        ? { code: 0, stdout: 'version 6.0', stderr: '' }
        : { code: 0, stdout: '  -h, --host ip\n  -p, --port port', stderr: '' };
    };
    const verdict = await verifyLlamaServerBinary(BIN, exec);
    expect(verdict).toEqual({ ok: true, check: 'llama-server answers --version and --help' });
    expect(ran).toEqual(['--version', '--help']);
  });
});
