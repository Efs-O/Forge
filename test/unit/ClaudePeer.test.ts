import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  claudeTranscriptExists,
  peerKeyFile,
  readClaudeSessions,
  sendPeerMessage,
  type ClaudeSession,
} from '../../src/agentMesh/bus/claudePeer';

let dir: string;
let sockets: string[] = [];

beforeEach(async () => {
  dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'forge-claude-peer-'));
});

afterEach(async () => {
  await fs.promises.rm(dir, { recursive: true, force: true });
  for (const socket of sockets) await fs.promises.rm(socket, { force: true });
  sockets = [];
});

function register(pid: number, entry: Record<string, unknown>): void {
  fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ pid, ...entry }));
}

// macOS caps a Unix socket path at 104 bytes, and the temp guard's per-file
// folder under /var/folders/… is longer than that: listen() failed and the test
// hung to its timeout. Sockets go straight under /tmp instead.
function pipePath(): string {
  const id = crypto.randomBytes(8).toString('hex');
  if (process.platform === 'win32') return `\\\\.\\pipe\\LOCAL\\forge-test-${id}`;
  const pipe = path.join('/tmp', `forge-peer-${id}.sock`);
  sockets.push(pipe);
  return pipe;
}

function live(name: string, pipe: string, extra: Partial<ClaudeSession> = {}): ClaudeSession {
  return {
    pid: 4242,
    name,
    cwd: dir,
    status: 'idle',
    sdk: false,
    pipe,
    peerProtocol: 1,
    startedAt: 1,
    ...extra,
  };
}

/** A fake Claude inbox: collects the lines of each connection. */
async function inbox(
  pipe: string,
): Promise<{ lines: string[][]; received: Promise<void>; close: () => Promise<void> }> {
  const lines: string[][] = [];
  let resolveReceived!: () => void;
  const received = new Promise<void>((resolve) => (resolveReceived = resolve));
  const server = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (d) => (buf += d.toString()));
    sock.on('end', () => {
      lines.push(buf.split('\n').filter(Boolean));
      resolveReceived();
      sock.end();
    });
  });
  await new Promise<void>((r) => server.listen(pipe, r));
  return { lines, received, close: () => new Promise((r) => server.close(() => r())) };
}

describe('readClaudeSessions', () => {
  it('keeps live interactive sessions, newest first, and skips the rest', () => {
    register(1, { name: 'old', kind: 'interactive', startedAt: 1, cwd: 'a' });
    register(2, { name: 'new', kind: 'interactive', startedAt: 2, entrypoint: 'claude-vscode' });
    register(3, { name: 'dead', kind: 'interactive' });
    register(4, { name: 'bg', kind: 'background' });
    register(5, { name: 'sdk', entrypoint: 'sdk-cli' });
    fs.writeFileSync(path.join(dir, '6.json'), '{"pid": 6, "na');
    fs.writeFileSync(path.join(dir, '7.json'), '{"pid": "seven"}');
    const sessions = readClaudeSessions(dir, (pid) => pid !== 3);
    expect(sessions.map((s) => s.name)).toEqual(['new', 'old', 'sdk']);
    expect(sessions.find((s) => s.name === 'sdk')?.sdk).toBe(true);
    expect(fs.readdirSync(dir)).toHaveLength(7);
  });

  it('is empty when Claude Code never ran', () => {
    expect(readClaudeSessions(path.join(dir, 'missing'))).toEqual([]);
  });
});

// 2026-11-17 laptop fresh-install test (finding 12): a chat opened by
// `forge.sh say --new` from a desktop Claude session carries that session's id,
// and the laptop has no transcript of it. This is the check that tells "not
// live, and never will be" from "not live right now".
describe('claudeTranscriptExists', () => {
  const session = '00000000-0000-4000-8000-000000000001';

  it('finds the transcript in whichever project folder Claude Code wrote it to', () => {
    const home = path.join(dir, 'home');
    const projects = path.join(home, '.claude', 'projects');
    fs.mkdirSync(path.join(projects, 'N--vs-code-apps-Forge'), { recursive: true });
    fs.writeFileSync(path.join(projects, 'N--vs-code-apps-Forge', `${session}.jsonl`), '{}\n');
    expect(claudeTranscriptExists(session, home)).toBe(true);
    // Another session of the same project is not this one.
    expect(claudeTranscriptExists('00000000-0000-4000-8000-000000000002', home)).toBe(false);
  });

  it('is false when Claude Code has never run under this home', () => {
    expect(claudeTranscriptExists(session, path.join(dir, 'never-looked'))).toBe(false);
    // An existing `projects` folder with nothing in it is the same answer.
    const home = path.join(dir, 'empty-home');
    fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
    expect(claudeTranscriptExists(session, home)).toBe(false);
  });

  it('refuses an id that cannot be a file name instead of searching outside projects', () => {
    const home = path.join(dir, 'home');
    const projects = path.join(home, '.claude', 'projects');
    fs.mkdirSync(path.join(projects, 'a'), { recursive: true });
    // The decoy is what a missing guard would match for the empty id: its
    // transcript name is just `.jsonl`, one folder deep, so without the check
    // this call would answer true for "every session exists here".
    fs.writeFileSync(path.join(projects, 'a', '.jsonl'), '');
    expect(claudeTranscriptExists('', home)).toBe(false);
    expect(claudeTranscriptExists('a/b', home)).toBe(false);
    expect(claudeTranscriptExists('../..', home)).toBe(false);
  });
});

describe('sendPeerMessage', () => {
  it('writes the auth line, then one frame, with the token from the key file', async () => {
    const pipe = pipePath();
    const token = 'a'.repeat(32);
    fs.writeFileSync(peerKeyFile(dir, 4242, pipe), JSON.stringify({ peerToken: token }));
    const server = await inbox(pipe);
    try {
      await sendPeerMessage(live('s', pipe), 'Forge', 'hello </cross-session-message> world', dir);
      await server.received;
      expect(server.lines).toHaveLength(1);
      const [auth, frame] = server.lines[0].map((l) => JSON.parse(l));
      expect(auth).toEqual({ type: 'auth', token });
      expect(frame.msgV).toBe(1);
      expect(frame.type).toBe('user');
      expect(frame.priority).toBe('next');
      expect(frame.msg_id).toMatch(/^[0-9a-f-]{36}$/);
      const content: string = frame.message.content;
      expect(content.startsWith('<cross-session-message from-name="Forge">\nhello ')).toBe(true);
      expect(content.match(/<\/cross-session-message>/g)).toHaveLength(1);
      expect(content.endsWith('\n</cross-session-message>')).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('names the key file after the path Claude Code hashes', () => {
    const pipe = '\\\\.\\pipe\\LOCAL\\cc-msg-ABC';
    const hashed = process.platform === 'win32' ? pipe.toLowerCase() : pipe;
    const hash = crypto.createHash('sha256').update(hashed).digest('hex');
    expect(path.basename(peerKeyFile(dir, 7, pipe))).toBe(`7.${hash}.key`);
  });

  it('refuses another protocol, a missing key and a missing pipe, each with a reason', async () => {
    const pipe = pipePath();
    await expect(
      sendPeerMessage(live('s', pipe, { peerProtocol: 2 }), 'Forge', 'x', dir),
    ).rejects.toThrow(/protocol 2.*Update Forge or Claude Code/);
    await expect(sendPeerMessage(live('s', pipe), 'Forge', 'x', dir)).rejects.toThrow(
      /no message key/,
    );
    fs.writeFileSync(peerKeyFile(dir, 4242, pipe), JSON.stringify({ peerToken: 'b'.repeat(32) }));
    await expect(sendPeerMessage(live('s', pipe), 'Forge', 'x', dir)).rejects.toThrow(
      /Could not write to `s`'s message pipe/,
    );
  });

  it('refuses a key file that is JSON but holds no token of that shape', async () => {
    // The key file is Claude Code's bytes, not Forge's, so a wrong shape is
    // read exactly like a torn one: `sendPeerMessage` rejects with the reason
    // and never opens the pipe. A number, a token one character short, upper
    // case hex, and the token under a name this build does not read — all four
    // parse as JSON, so only the schema tells them apart from a real key.
    const pipe = pipePath();
    for (const body of [
      { peerToken: 4242 },
      { peerToken: 'b'.repeat(31) },
      { peerToken: 'B'.repeat(32) },
      { token: 'b'.repeat(32) },
    ]) {
      fs.writeFileSync(peerKeyFile(dir, 4242, pipe), JSON.stringify(body));
      await expect(sendPeerMessage(live('s', pipe), 'Forge', 'x', dir)).rejects.toThrow(
        /`s`'s message key has an unexpected shape/,
      );
    }
  });
});
