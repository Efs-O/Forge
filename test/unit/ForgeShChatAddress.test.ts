/**
 * B1 of docs/plans/AGENT_ADDRESS_BY_NAME_PLAN.md: `forge.sh --to` accepts a
 * chat title as well as a chat id, resolved client-side against every
 * reachable window's `GET /agent/chats`. Two fake windows answer here, so the
 * matching rules are tested where they live — in the script:
 *
 * - an exact title (trimmed, case-insensitive) resolves to its id and the rest
 *   of the verb runs unchanged;
 * - two windows naming the same title refuse with both ids ("use the id");
 * - an unknown name refuses with a list of at most 10 chats, open ones first;
 * - an id-shaped unknown passes through untouched, so the server's 404 and
 *   the exchange-id hint still answer;
 * - a window answering non-200 for /agent/chats counts as reached with 0 chats
 *   (an older Forge), and id-shaped targets keep working there.
 *
 * Runs under TEST_BASH only, never a bare `bash` (WSL cannot read these
 * paths), and waits on no timers: every fake answers immediately.
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import { busPaths, type BusPaths } from '../../src/agentMesh/bus/agentBus';
import { CLIENT_SCRIPT } from '../../src/agentMesh/bus/busContent';
import { TEST_BASH } from '../support/bash';
import { listenLoopback } from '../support/listenLoopback';

const TOKEN = 'f'.repeat(64);

function gitBashPath(windowsPath: string): string {
  const match = /^([A-Za-z]):[\\/](.*)$/u.exec(windowsPath);
  if (!match) return windowsPath.replace(/\\/gu, '/');
  return `/${match[1].toLowerCase()}/${match[2].replace(/\\/gu, '/')}`;
}

function gitBashEnvironment(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const runDir = inject('tempGuardRunDir');
  const env: NodeJS.ProcessEnv = { ...process.env };
  // A vitest run started inside an agent session leaks that session's id into
  // forge.sh, and then every fake window claims it as a linked session. Drop
  // the agent identities; a test that needs one sets it via `overrides`.
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CODEX_SESSION_ID;
  delete env.COPILOT_AGENT_SESSION_ID;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  return {
    ...env,
    ...overrides,
    ...(process.platform === 'win32' ? { TEMP: runDir, TMP: runDir } : {}),
    TMPDIR: process.platform === 'win32' ? gitBashPath(runDir) : runDir,
  };
}

interface FakeChat {
  id: string;
  title: string;
  closed?: boolean;
}

interface FakeWindow {
  url: string;
  /** Every request line this window received, in order. */
  queries: string[];
  setChats(chats: FakeChat[]): void;
  close(): Promise<void>;
}

/** A window that serves /agent/chats, /agent/holds-link and the reads `status`
 *  and `view` make, and records what it was asked. `chats: null` makes it an
 *  older Forge: /agent/chats answers 404 there, which counts as reached with
 *  0 chats and never as a refusal. */
async function startWindow(holder: boolean, chats: FakeChat[] | null): Promise<FakeWindow> {
  let current = chats;
  const queries: string[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    queries.push(req.url ?? '');
    if (url.pathname === '/agent/chats' && current !== null) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          windowId: 'fake-window',
          workspace: 'C:/fake',
          models: [],
          chats: current.map((chat) => ({
            id: chat.id,
            title: chat.title,
            running: false,
            closed: chat.closed === true,
          })),
        }),
      );
      return;
    }
    if (url.pathname === '/agent/holds-link') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ holdsLink: holder, cwdMatch: 0 }));
      return;
    }
    if (url.pathname === '/agent/status') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Chat: t\nState: idle\nQueued from you: 0\n');
      return;
    }
    if (url.pathname === '/agent/view') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('the latest answer\n');
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"not found"}');
  });
  const port = await listenLoopback(server);
  return {
    url: `http://127.0.0.1:${port}`,
    queries,
    setChats(next: FakeChat[]) {
      current = next;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe.skipIf(!TEST_BASH)('forge.sh --to by chat name (B1)', () => {
  let home: string;
  let paths: BusPaths;
  let windows: FakeWindow[];

  beforeEach(async () => {
    home = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'forge-sh-address-'));
    paths = busPaths(home);
    await fs.promises.mkdir(path.join(paths.root, 'endpoints'), { recursive: true });
    await fs.promises.writeFile(paths.script, CLIENT_SCRIPT, 'utf8');
  });

  afterEach(async () => {
    windows = [];
    await fs.promises.rm(home, { recursive: true, force: true });
  });

  /** Two fake windows in `endpoints/`, plus endpoint.json pointing at A. */
  async function setUpWindows(a: FakeChat[], b: FakeChat[] | null): Promise<void> {
    const windowA = await startWindow(true, a);
    const windowB = await startWindow(false, b);
    windows = [windowA, windowB];
    const endpoint = (windowId: string, url: string) =>
      JSON.stringify({ windowId, url, token: TOKEN, pid: process.pid }, null, 2);
    await fs.promises.writeFile(
      path.join(paths.root, 'endpoints', 'window-a.json'),
      endpoint('00000000-0000-4000-8000-0000000000a1', windowA.url),
    );
    await fs.promises.writeFile(
      path.join(paths.root, 'endpoints', 'window-b.json'),
      endpoint('00000000-0000-4000-8000-0000000000a2', windowB.url),
    );
    await fs.promises.writeFile(
      paths.endpoint,
      endpoint('00000000-0000-4000-8000-0000000000a1', windowA.url),
    );
  }

  function closeWindows(): Promise<void> {
    return Promise.all(windows.map((window) => window.close())).then(() => undefined);
  }

  function run(args: string[]): Promise<{ code: number; out: string }> {
    return new Promise((resolve) => {
      const child = execFile(
        TEST_BASH!,
        [paths.script.replace(/\\/g, '/'), ...args],
        { timeout: 20_000, env: gitBashEnvironment() },
        (err, stdout, stderr) => {
          const code = err ? ((err as { code?: number }).code ?? 1) : 0;
          resolve({ code: typeof code === 'number' ? code : 1, out: stdout + stderr });
        },
      );
      child.stdin?.end('');
    });
  }

  it('resolves a title with spaces to its chat id, trimmed and case-insensitive', async () => {
    await setUpWindows(
      [{ id: 'chat-x', title: 'Nightly Build Runner' }],
      [{ id: 'chat-y', title: 'Other Chat' }],
    );
    try {
      const result = await run(['status', 'claude', '--to', '  nightly build runner  ']);
      expect(result.code, result.out).toBe(0);
      expect(result.out).toContain('State: idle');
      const statusQuery = windows[0].queries.find((query) => query.startsWith('/agent/status'));
      expect(statusQuery).toContain('conversation_id=chat-x');
      expect(statusQuery).not.toContain('Nightly');
    } finally {
      await closeWindows();
    }
  });

  it('refuses a title two windows share, naming both chats', async () => {
    await setUpWindows(
      [{ id: 'dup-a', title: 'Shared Name' }],
      [{ id: 'dup-b', title: 'Shared Name' }],
    );
    try {
      const result = await run(['status', 'claude', '--to', 'Shared Name']);
      expect(result.code).toBe(2);
      expect(result.out).toContain('More than one chat is named "Shared Name"');
      expect(result.out).toContain('Shared Name (dup-a)');
      expect(result.out).toContain('Shared Name (dup-b)');
      expect(result.out).toContain('use the id');
      expect(windows[0].queries.some((query) => query.startsWith('/agent/status'))).toBe(false);
    } finally {
      await closeWindows();
    }
  });

  it('lists at most 10 chats, open ones first, for an unknown name', async () => {
    const openA = Array.from({ length: 8 }, (_, index) => ({
      id: `open-a${index + 1}`,
      title: `Open A${index + 1}`,
    }));
    const closedA = Array.from({ length: 4 }, (_, index) => ({
      id: `closed-a${index + 1}`,
      title: `Closed A${index + 1}`,
      closed: true,
    }));
    await setUpWindows([...openA, ...closedA], [{ id: 'open-b1', title: 'Open B1' }]);
    try {
      const result = await run(['status', 'claude', '--to', 'Ghost Chat']);
      expect(result.code).toBe(2);
      expect(result.out).toContain('No chat named "Ghost Chat"');
      // 9 open chats exist (8 in A, 1 in B); the list holds 10: all 9 open,
      // then the first closed one — the rest are cut.
      expect(result.out.match(/\((open-|closed-)/gu)).toHaveLength(10);
      expect(result.out).toContain('Open A8 (open-a8)');
      expect(result.out).toContain('Open B1 (open-b1)');
      expect(result.out).toContain('Closed A1 (closed-a1)');
      expect(result.out).not.toContain('Closed A2');
      expect(result.out.indexOf('Open A1')).toBeLessThan(result.out.indexOf('Closed A1'));
    } finally {
      await closeWindows();
    }
  });

  it('passes an id-shaped unknown through to the server', async () => {
    await setUpWindows([{ id: 'chat-x', title: 'Real Chat' }], []);
    try {
      const result = await run(['status', 'claude', '--to', 'ghost-id']);
      expect(result.code, result.out).toBe(0);
      const statusQuery = windows[0].queries.find((query) => query.startsWith('/agent/status'));
      expect(statusQuery).toContain('conversation_id=ghost-id');
    } finally {
      await closeWindows();
    }
  });

  it('answers the not-reachable exit for a title when no window is reachable', async () => {
    // No endpoint file and no endpoint.json: 0 reachable windows. A title can
    // not be resolved, and the shape check must not answer "bad conversation id"
    // — the verb's own not-reachable exit does (Neon validate finding 1).
    const result = await run(['status', 'claude', '--to', 'Nightly Build Runner']);
    expect(result.code).toBe(1);
    expect(result.out).toContain(
      'forge.sh: not reachable: open Forge with control_server and agent_bus enabled',
    );
    expect(result.out).not.toContain('No chat named');
    expect(result.out).not.toContain('bad conversation id');
  });

  it('answers the not-reachable exit for a title when only stale endpoint files exist', async () => {
    // Endpoint files whose windows never connected are closed and skipped, so
    // again 0 reachable windows — the same not-reachable exit, never a name
    // refusal or a shape refusal.
    await fs.promises.writeFile(
      path.join(paths.root, 'endpoints', 'stale.json'),
      JSON.stringify({
        windowId: 'stale',
        url: 'http://127.0.0.1:1',
        token: TOKEN,
        pid: process.pid,
      }),
    );
    const result = await run(['status', 'claude', '--to', 'Nightly Build Runner']);
    expect(result.code).toBe(1);
    expect(result.out).toContain('not reachable');
    expect(result.out).not.toContain('No chat named');
  });

  it('dedupes one chat listed by two endpoint files naming the same window', async () => {
    // Two endpoint files can name the same live window, so its chats arrive
    // twice; the matcher dedupes by chat id, or one chat reads as a duplicate.
    const windowA = await startWindow(true, [{ id: 'same-chat', title: 'Same Name' }]);
    windows = [windowA];
    const endpoint = (windowId: string, url: string) =>
      JSON.stringify({ windowId, url, token: TOKEN, pid: process.pid }, null, 2);
    try {
      await fs.promises.writeFile(
        path.join(paths.root, 'endpoints', 'a.json'),
        endpoint('win-1', windowA.url),
      );
      await fs.promises.writeFile(
        path.join(paths.root, 'endpoints', 'b.json'),
        endpoint('win-2', windowA.url),
      );
      // Without a sender identity the verb reads endpoint.json for its request;
      // point it at the same window.
      await fs.promises.writeFile(paths.endpoint, endpoint('win-1', windowA.url));
      const result = await run(['status', 'claude', '--to', 'Same Name']);
      expect(result.code, result.out).toBe(0);
      expect(result.out).not.toContain('More than one chat');
      const statusQuery = windowA.queries.find((query) => query.startsWith('/agent/status'));
      expect(statusQuery).toContain('conversation_id=same-chat');
    } finally {
      await closeWindows();
    }
  });

  it('resolves a title holding quotes and brackets', async () => {
    await setUpWindows([{ id: 'chat-q', title: 'Fix "the" [bug]' }], []);
    try {
      const result = await run(['status', 'claude', '--to', 'Fix "the" [bug]']);
      expect(result.code, result.out).toBe(0);
      const statusQuery = windows[0].queries.find((query) => query.startsWith('/agent/status'));
      expect(statusQuery).toContain('conversation_id=chat-q');
    } finally {
      await closeWindows();
    }
  });

  it('keeps id-shaped targets working when a window answers non-200 for /agent/chats', async () => {
    // Window B is an older Forge: its /agent/chats answers 404, which counts
    // as reached with 0 chats, never as a refusal — so the fake windows the
    // AgentRoutes tests run against keep working for id-shaped targets.
    await setUpWindows([{ id: 'chat-x', title: 'Real Chat' }], null);
    try {
      const result = await run(['status', 'claude', '--to', 'older-id']);
      expect(result.code, result.out).toBe(0);
      const statusQuery = windows[0].queries.find((query) => query.startsWith('/agent/status'));
      expect(statusQuery).toContain('conversation_id=older-id');
    } finally {
      await closeWindows();
    }
  });
});
