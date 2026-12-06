import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { codexMessage, queueToCodex } from '../../src/agentMesh/bus/codexDelivery';

const { resolveExecutable } = vi.hoisted(() => ({ resolveExecutable: vi.fn() }));

vi.mock('../../src/cliAgents/resolveCliExecutable', () => ({
  resolveCliExecutable: resolveExecutable,
}));

const thread = '12345678-1234-1234-1234-123456789abc';
const replyPath = 'C:\\Users\\tester\\.forge\\agent-bus\\outbox\\fg1791234567890-12345678-reply.md';

// Every codexMessage has blank lines. Through cmd.exe a line break ends the
// command, so the open Codex session received the subject line and nothing
// else: no question, no reply instructions, and the asker waited 20 minutes.
describe.runIf(process.platform === 'win32')('codex queue message delivery', () => {
  let dir: string;
  let argvFile: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge codex queue '));
    argvFile = path.join(dir, 'argv.json');
    const script = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(
      script,
      `require('fs').writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));\n`,
    );
  });

  afterEach(() => {
    vi.clearAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('delivers the whole multi-line message through an npm shim', { timeout: 35_000 }, async () => {
    const shim = path.join(dir, 'codex.cmd');
    fs.writeFileSync(
      shim,
      '@ECHO off\r\nSETLOCAL\r\nSET dp0=%~dp0\r\nSET "_prog=node"\r\n' +
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  ' +
        '"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
    );
    resolveExecutable.mockResolvedValue(shim);
    const message = codexMessage(replyPath, 'fg1791234567890-12345678', 's', 'a & b\n"%PATH%"');

    // On a loaded GitHub Windows runner this spawn has timed out at 15 s
    // (run 45342857826; 2026-12-05 Publish run). unwrapNpmCmdShim skips cmd.exe
    // and spawns node.exe directly, but spawnCliProcess still runs reg.exe
    // (PATH refresh), where.exe (node lookup), node.exe, and the background
    // powershell.exe job-keeper cold start (Add-Type) alongside parallel
    // Vitest workers. Keep the guard at 28 s (under QUEUE_TIMEOUT_MS = 30 s)
    // inside a 35 s test bound so slow CI starts pass while real hangs still
    // report how far they got.
    const abort = new AbortController();
    const guard = setTimeout(() => abort.abort(), 28_000);
    try {
      await queueToCodex('codex', thread, message, abort.signal);
    } catch (err) {
      throw new Error(
        `queueToCodex did not finish (fake codex.js ran: ${fs.existsSync(argvFile)}): ` +
          (err instanceof Error ? err.message : String(err)),
      );
    } finally {
      clearTimeout(guard);
    }

    expect(JSON.parse(fs.readFileSync(argvFile, 'utf8'))).toEqual([
      'queue',
      '--thread',
      thread,
      '--message',
      message,
    ]);
    // A cmd.exe shim starting node took over 5 s on a loaded GitHub Windows runner.
  });

  it('refuses before spawning when the shim can only run through cmd.exe', async () => {
    const shim = path.join(dir, 'codex.bat');
    fs.writeFileSync(shim, `@node "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`);
    resolveExecutable.mockResolvedValue(shim);
    const message = codexMessage(replyPath, 'fg1791234567890-12345678', 's', 'question');

    await expect(queueToCodex('codex', thread, message)).rejects.toThrow(/line break/);
    expect(fs.existsSync(argvFile)).toBe(false);
  });
});
