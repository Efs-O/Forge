import { spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TEST_BASH } from '../support/bash';
import { busPaths, type BusPaths } from '../../src/agentMesh/bus/agentBus';
import { CLIENT_SCRIPT } from '../../src/agentMesh/bus/busContent';
import { collectCopilotExisting, sameFolder } from '../../src/agentMesh/links/agentTargetStores';
import { appendEvent, exchangeLogPaths } from '../../src/agentMesh/state/exchangeLog';
import {
  RETAINED_DETAIL,
  retainVerdict,
  verdictEventId,
} from '../../src/agentMesh/state/verdictArtifact';
import { AgentRoutes } from '../../src/backend/agentRoutes';
import type { AgentInbox } from '../../src/agentMesh/bus/agentInbox';
import type { AgentSessionsReport } from '../../src/backend/agentSessionsRoute';

const CLAUDE_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CLAUDE_ID = '22222222-2222-4222-8222-222222222222';
const CODEX_ID = '33333333-3333-4333-8333-333333333333';
const COPILOT_ID_1 = '44444444-4444-4444-8444-444444444444';
const COPILOT_ID_2 = '55555555-5555-4555-8555-555555555555';
const TOKEN = 'test-token-sessions';
/**
 * The wait deadline for tests whose expected result is a count of failed polls.
 * Each poll starts `node` to read the answer, so five polls can take longer than
 * a few seconds on a loaded machine; a short wall-clock budget then answers 124
 * (timed out) before the fifth failure is reached. The ceiling here is never
 * reached: the failure count ends these runs, and `runBash` still kills a hang.
 * The 124 path has its own test (the `running` state, with a 1 s budget).
 */
const FAILURE_COUNT_DEADLINE_SECONDS = '600';
/**
 * The D7 test runs four bash calls, two of them counting failed polls, so the file-wide
 * 20 s test timeout is too tight under load. Each call is still killed by `runBash` at 15 s.
 */
const D7_TIMEOUT_MS = 90_000;

const servers: http.Server[] = [];
const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('expected tcp address');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function writeClient(home: string, url: string, token = TOKEN): BusPaths {
  const paths = busPaths(home);
  fs.mkdirSync(paths.root, { recursive: true });
  fs.writeFileSync(paths.script, CLIENT_SCRIPT, 'utf8');
  fs.writeFileSync(paths.endpoint, JSON.stringify({ url, token, windowId: 'win-1' }), 'utf8');
  return paths;
}

const stubInbox: Pick<AgentInbox, 'accept' | 'cancel' | 'release' | 'isQueued'> = {
  accept: () => undefined,
  cancel: () => 0,
  release: () => false,
  isQueued: () => false,
};

function runBash(
  script: string,
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined>; input?: string } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  if (!TEST_BASH) throw new Error('TEST_BASH is unavailable');
  const bash = TEST_BASH;
  return new Promise((resolve, reject) => {
    const child = spawn(bash, [script, ...args], {
      cwd: options.cwd,
      env: {
        PATH: process.env['PATH'] ?? '',
        SYSTEMROOT: process.env['SYSTEMROOT'] ?? '',
        TEMP: process.env['TEMP'] ?? os.tmpdir(),
        TMP: process.env['TMP'] ?? os.tmpdir(),
        ...options.env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
    }, 15_000);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
    child.stdin.end(options.input ?? '');
  });
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('GET /agent/sessions and Copilot store listing (B1)', () => {
  it('collects Copilot sessions for a folder and survives one malformed workspace.yaml', async () => {
    const home = tempDir('forge-copilot-list-');
    const windows = process.platform === 'win32';
    const folder = windows ? 'N:/ws/repo' : '/ws/repo';
    const cwdLine = windows ? 'n:\\\\ws\\\\repo\\\\' : '/ws/repo/';
    const goodDir = path.join(home, '.copilot', 'session-state', COPILOT_ID_1);
    const badDir = path.join(home, '.copilot', 'session-state', COPILOT_ID_2);
    fs.mkdirSync(goodDir, { recursive: true });
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(
      path.join(goodDir, 'workspace.yaml'),
      `id: ${COPILOT_ID_1}\ncwd: "${cwdLine}"\nname: "Good session"\nupdated_at: "2026-12-24T20:00:00Z"\n`,
      'utf8',
    );
    fs.writeFileSync(path.join(badDir, 'workspace.yaml'), 'not: [valid: yaml', 'utf8');

    const errors: string[] = [];
    const rows = await collectCopilotExisting(folder, errors, home);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      agent: 'copilot',
      sessionId: COPILOT_ID_1,
      title: 'Good session',
      state: 'resumable',
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(COPILOT_ID_2);
  });

  it('normalizes Windows slash and trailing-slash folder forms', () => {
    if (process.platform === 'win32') {
      expect(sameFolder('n:\\x', 'N:/x/')).toBe(true);
    } else {
      expect(sameFolder('/tmp/x', '/tmp/x/')).toBe(true);
    }
  });

  it('returns 400 listing all four agent names for a bad agent query', async () => {
    const home = tempDir('forge-sessions-400-');
    const routes = new AgentRoutes({
      paths: () => busPaths(home),
      inbox: stubInbox,
      token: TOKEN,
      sessions: async (): Promise<AgentSessionsReport> => ({ sessions: [], errors: [] }),
    });
    routes.setEnabled(true);
    const srv = await startServer((req, res) => routes.handle(req, res));
    const response = await fetch(
      `${srv.url}/agent/sessions?agent=gemini&folder=${encodeURIComponent(home)}`,
      {
        headers: { Authorization: `Bearer ${TOKEN}` },
      },
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('claude');
    expect(body.error).toContain('codex');
    expect(body.error).toContain('copilot');
    expect(body.error).toContain('antigravity');
  });
});

describe('exchange/verdict routes for exchanges with no conversation (B2)', () => {
  let home: string;
  let paths: BusPaths;
  let routes: AgentRoutes;
  let url: string;
  const exchangeId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  beforeEach(async () => {
    home = tempDir('forge-noconv-');
    paths = busPaths(home);
    fs.mkdirSync(paths.root, { recursive: true });
    const logPaths = exchangeLogPaths(paths.root);
    const common = {
      exchangeId,
      workspace: home,
      from: 'claude',
      senderSessionId: CLAUDE_ID,
      to: 'codex',
      type: 'direct',
    };
    await appendEvent(logPaths, { ...common, eventId: exchangeId, ts: 1, state: 'created' });
    await appendEvent(logPaths, {
      ...common,
      eventId: `accepted-${exchangeId}`,
      ts: 2,
      state: 'accepted',
    });
    const tmpFile = path.join(paths.root, 'outbox', `${exchangeId}.tmp`);
    fs.mkdirSync(path.dirname(tmpFile), { recursive: true });
    fs.writeFileSync(tmpFile, 'Full direct answer\n', 'utf8');
    retainVerdict(paths.root, tmpFile, exchangeId);
    await appendEvent(logPaths, {
      ...common,
      eventId: verdictEventId(exchangeId),
      ts: 3,
      type: 'verdict',
      state: 'completed',
      detail: `answer ${RETAINED_DETAIL}`,
    });
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: stubInbox,
      token: TOKEN,
    });
    routes.setEnabled(true);
    const srv = await startServer((req, res) => routes.handle(req, res));
    url = srv.url;
  });

  it('allows sender session and refuses another session for exchange, read-verdict and ack-verdict', async () => {
    const headers = { Authorization: `Bearer ${TOKEN}` };

    const otherEx = await fetch(
      `${url}/agent/exchange?from=claude&id=${exchangeId}&kind=claude&sessionId=${OTHER_CLAUDE_ID}`,
      { headers },
    );
    expect(otherEx.status).toBe(404);

    const otherRead = await fetch(
      `${url}/agent/read-verdict?from=claude&id=${exchangeId}&kind=claude&sessionId=${OTHER_CLAUDE_ID}`,
      { headers },
    );
    expect(otherRead.status).toBe(404);

    const ownEx = await fetch(
      `${url}/agent/exchange?from=claude&id=${exchangeId}&kind=claude&sessionId=${CLAUDE_ID}`,
      { headers },
    );
    expect(ownEx.status).toBe(200);
    expect(await ownEx.json()).toMatchObject({ state: 'completed', hasVerdict: true });

    const ownRead = await fetch(
      `${url}/agent/read-verdict?from=claude&id=${exchangeId}&kind=claude&sessionId=${CLAUDE_ID}`,
      { headers },
    );
    expect(ownRead.status).toBe(200);
    expect(await ownRead.text()).toContain('Full direct answer');

    const otherAck = await fetch(`${url}/agent/ack-verdict`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        from: 'claude',
        id: exchangeId,
        kind: 'claude',
        sessionId: OTHER_CLAUDE_ID,
      }),
    });
    expect(otherAck.status).toBe(404);

    const ownAck = await fetch(`${url}/agent/ack-verdict`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        from: 'claude',
        id: exchangeId,
        kind: 'claude',
        sessionId: CLAUDE_ID,
      }),
    });
    expect(ownAck.status).toBe(200);
    expect(await ownAck.json()).toMatchObject({ acknowledged: true });
  });
});

describe('forge.sh sessions and send <agent>:<id> --wait (B2, B4)', () => {
  it('refuses invalid direct sends and steers before any HTTP call', async () => {
    const home = tempDir('forge-sh-refuse-');
    const paths = writeClient(home, 'http://127.0.0.1:1');
    const env = { CLAUDE_CODE_SESSION_ID: CLAUDE_ID };

    const badAgent = await runBash(paths.script, ['send', 'claude', `gemini:${CODEX_ID}`], { env });
    expect(badAgent.status).toBe(2);
    expect(badAgent.stderr).toContain('bad recipient agent');

    const badId = await runBash(paths.script, ['send', 'claude', 'codex:bad/id'], { env });
    expect(badId.status).toBe(2);
    expect(badId.stderr).toContain('bad session id');

    const machineDirect = await runBash(
      paths.script,
      ['send', 'claude', `codex:${CODEX_ID}`, '--machine', 'laptop'],
      { env },
    );
    expect(machineDirect.status).toBe(2);
    expect(machineDirect.stderr).toContain('unsupported with --machine');

    const steerDirect = await runBash(paths.script, ['steer', 'claude', `codex:${CODEX_ID}`], {
      env,
    });
    expect(steerDirect.status).toBe(2);
    expect(steerDirect.stderr).toContain('send it as a new message');

    const missingEnv = await runBash(paths.script, ['send', 'claude', `codex:${CODEX_ID}`], {
      env: {},
    });
    expect(missingEnv.status).toBe(2);
    expect(missingEnv.stderr).toContain('CLAUDE_CODE_SESSION_ID is not set');

    const forgeWait = await runBash(paths.script, ['send', 'claude', 'forge', '--wait'], {
      env,
      input: 'hello forge',
    });
    expect(forgeWait.status).toBe(2);
    expect(forgeWait.stderr).toContain('forge.sh wait');
  });

  it('prints sessions columns, caller marker, and stderr errors', async () => {
    const home = tempDir('forge-sh-sessions-');
    const srv = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/agent/holds-link') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ holdsLink: false, cwdMatch: 1 }));
        return;
      }
      if (url.pathname === '/agent/sessions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            sessions: [
              {
                agent: 'claude',
                sessionId: CLAUDE_ID,
                state: 'live',
                store: 'cli',
                lastActivityMs: Date.now() - 120_000,
                title: 'Caller chat',
                isCaller: true,
              },
              {
                agent: 'antigravity',
                sessionId: CODEX_ID,
                state: 'resumable',
                store: 'ide',
                lastActivityMs: Date.now() - 3600_000,
                title: 'IDE chat',
              },
            ],
            errors: ['Codex discovery failed: binary missing'],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const paths = writeClient(home, srv.url);
    const res = await runBash(paths.script, ['sessions', 'claude'], {
      env: { CLAUDE_CODE_SESSION_ID: CLAUDE_ID },
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(`claude:${CLAUDE_ID}  live  cli`);
    expect(res.stdout).toContain('(you)');
    expect(res.stdout).toContain(`antigravity:${CODEX_ID}  resumable  ide`);
    expect(res.stderr).toContain('Codex discovery failed: binary missing');
  });

  it('prints one line with --folder hint when sessions is empty and passes --folder through (C4)', async () => {
    const home = tempDir('forge-sh-sessions-empty-');
    const otherDir = tempDir('forge-sh-other-folder-');
    let seenFolder = '';
    const srv = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/agent/holds-link') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ holdsLink: false, cwdMatch: 1 }));
        return;
      }
      if (url.pathname === '/agent/sessions') {
        seenFolder = url.searchParams.get('folder') ?? '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sessions: [], errors: [] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const paths = writeClient(home, srv.url);
    const res = await runBash(paths.script, ['sessions', 'claude', '--folder', otherDir], {
      env: { CLAUDE_CODE_SESSION_ID: CLAUDE_ID },
    });
    expect(res.status).toBe(0);
    expect(seenFolder.toLowerCase()).toContain(path.basename(otherDir).toLowerCase());
    expect(res.stdout.trim()).toBe(
      `No sessions found for ${seenFolder}. For another project: forge.sh sessions claude --folder <path>`,
    );
  });

  it('waits, retries a transient poll failure, prints verdict, and acks after print', async () => {
    const home = tempDir('forge-sh-wait-ok-');
    const work = tempDir('forge-sh-wait-file-');
    const numericFile = path.join(work, '45');
    fs.writeFileSync(numericFile, 'Body from numeric file', 'utf8');

    const callOrder: string[] = [];
    let pollCount = 0;
    let receivedBody = '';
    let receivedQuery = '';

    const srv = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/agent/holds-link') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ holdsLink: false, cwdMatch: 1 }));
        return;
      }
      if (url.pathname === '/agent/message') {
        receivedQuery = url.search;
        let buf = '';
        req.on('data', (c: Buffer) => (buf += c.toString('utf8')));
        req.on('end', () => {
          receivedBody = buf;
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ relayed: true, exchangeId: 'ex-wait-1' }));
        });
        return;
      }
      if (url.pathname === '/agent/exchange') {
        pollCount += 1;
        callOrder.push(`exchange-${pollCount}`);
        if (pollCount === 1) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'reloading' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ state: 'completed', hasVerdict: true }));
        return;
      }
      if (url.pathname === '/agent/read-verdict') {
        callOrder.push('read-verdict');
        res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
        res.end('The complete answer text');
        return;
      }
      if (url.pathname === '/agent/ack-verdict') {
        callOrder.push('ack-verdict');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ acknowledged: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const paths = writeClient(home, srv.url);
    const res = await runBash(
      paths.script,
      ['send', 'claude', `codex:${CODEX_ID}`, '--wait', './45'],
      {
        cwd: work,
        env: {
          CLAUDE_CODE_SESSION_ID: CLAUDE_ID,
          FORGE_EXCHANGE_POLL_MS: '10',
          FORGE_EXCHANGE_TIMEOUT_SECONDS: '5',
        },
      },
    );
    expect(res.status).toBe(0);
    expect(receivedQuery).toContain(`to_session=${CODEX_ID}`);
    expect(receivedQuery).toContain('collect=1');
    expect(receivedBody).toBe('Body from numeric file');
    expect(res.stdout).toContain('The complete answer text');
    expect(res.stderr).toMatch(
      /Sent as exchange ex-wait-1; waiting for the answer\. If this command is cut off: bash "[^"]*forge\.sh" read-verdict claude ex-wait-1/,
    );
    expect(callOrder).toEqual(['exchange-1', 'exchange-2', 'read-verdict', 'ack-verdict']);
  });

  it('exits 1 with detail on failed exchange and 124 with read-verdict command on timeout', async () => {
    const home = tempDir('forge-sh-wait-err-');
    let mode: 'failed' | 'timeout' = 'failed';
    let acked = false;
    const srv = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/agent/holds-link') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ holdsLink: false, cwdMatch: 1 }));
        return;
      }
      if (url.pathname === '/agent/message') {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ relayed: true, exchangeId: 'ex-wait-err' }));
        return;
      }
      if (url.pathname === '/agent/exchange') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (mode === 'failed') {
          res.end(JSON.stringify({ state: 'failed', failureState: 'crashed', detail: 'CLI died' }));
        } else {
          res.end(JSON.stringify({ state: 'running', hasVerdict: false }));
        }
        return;
      }
      if (url.pathname === '/agent/ack-verdict') {
        acked = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ acknowledged: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const paths = writeClient(home, srv.url);

    const failRes = await runBash(paths.script, ['send', 'claude', `codex:${CODEX_ID}`, '--wait'], {
      env: {
        CLAUDE_CODE_SESSION_ID: CLAUDE_ID,
        FORGE_EXCHANGE_POLL_MS: '10',
        FORGE_EXCHANGE_TIMEOUT_SECONDS: '2',
      },
      input: 'hello',
    });
    expect(failRes.status).toBe(1);
    expect(failRes.stderr).toContain('CLI died');
    expect(acked).toBe(false);

    mode = 'timeout';
    const timeoutRes = await runBash(
      paths.script,
      ['send', 'claude', `codex:${CODEX_ID}`, '--wait'],
      {
        env: {
          CLAUDE_CODE_SESSION_ID: CLAUDE_ID,
          FORGE_EXCHANGE_POLL_MS: '10',
          FORGE_EXCHANGE_TIMEOUT_SECONDS: '1',
        },
        input: 'hello',
      },
    );
    expect(timeoutRes.status).toBe(124);
    expect(timeoutRes.stderr).toMatch(/bash "[^"]*forge\.sh" read-verdict claude ex-wait-err/);
    expect(acked).toBe(false);
  });

  it('refuses nonexistent absolute --folder paths on sessions and say, accepts spaces and valid forms (D5)', async () => {
    const home = tempDir('forge-sh-folder-');
    const spaced = path.join(tempDir('forge-sh-space-'), 'my project');
    fs.mkdirSync(spaced, { recursive: true });
    let seenFolder = '';
    const srv = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/agent/holds-link') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ holdsLink: false, cwdMatch: 1 }));
        return;
      }
      if (url.pathname === '/agent/sessions') {
        seenFolder = url.searchParams.get('folder') ?? '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sessions: [], errors: [] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const paths = writeClient(home, srv.url);
    const env = { CLAUDE_CODE_SESSION_ID: CLAUDE_ID };

    for (const missing of ['/nonexistent/abc', 'N:\\nonexistent\\abc', 'N:/nonexistent/abc']) {
      const sessRes = await runBash(paths.script, ['sessions', 'claude', '--folder', missing], {
        env,
      });
      expect(sessRes.status).toBe(2);
      expect(sessRes.stderr).toContain(`folder does not exist: ${missing}`);

      const sayRes = await runBash(paths.script, ['say', 'claude', '--new', '--folder', missing], {
        env,
        input: 'hi',
      });
      expect(sayRes.status).toBe(2);
      expect(sayRes.stderr).toContain(`folder does not exist: ${missing}`);
    }

    const forms =
      process.platform === 'win32'
        ? [spaced.replace(/\//g, '\\'), spaced.replace(/\\/g, '/'), path.basename(spaced)]
        : [spaced, `${spaced}/`, path.basename(spaced)];
    for (const form of forms) {
      const ok = await runBash(paths.script, ['sessions', 'claude', '--folder', form], {
        cwd: path.dirname(spaced),
        env,
      });
      expect(ok.status).toBe(0);
      expect(seenFolder.toLowerCase()).toContain('my project');
    }
  });

  it(
    'counts non-JSON 200 and unknown-state 200 as failed polls without stack traces, and retries read-verdict (D7)',
    async () => {
      const home = tempDir('forge-sh-wait-bad-');
      let mode: 'nonjson' | 'unknown' | 'read-retry' | 'read-fail' = 'nonjson';
      let readCalls = 0;
      let acked = false;
      const srv = await startServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (url.pathname === '/agent/holds-link') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ holdsLink: false, cwdMatch: 1 }));
          return;
        }
        if (url.pathname === '/agent/message') {
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ relayed: true, exchangeId: 'ex-wait-bad' }));
          return;
        }
        if (url.pathname === '/agent/exchange') {
          if (mode === 'nonjson') {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<html>not json</html>');
          } else if (mode === 'unknown') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ state: 'mystery' }));
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ state: 'completed', hasVerdict: true }));
          }
          return;
        }
        if (url.pathname === '/agent/read-verdict') {
          readCalls += 1;
          if (mode === 'read-fail' || (mode === 'read-retry' && readCalls === 1)) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'busy' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('recovered answer');
          return;
        }
        if (url.pathname === '/agent/ack-verdict') {
          acked = true;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ acknowledged: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      const paths = writeClient(home, srv.url);
      const env = {
        CLAUDE_CODE_SESSION_ID: CLAUDE_ID,
        FORGE_EXCHANGE_POLL_MS: '10',
        FORGE_EXCHANGE_TIMEOUT_SECONDS: FAILURE_COUNT_DEADLINE_SECONDS,
      };

      const nonJson = await runBash(
        paths.script,
        ['send', 'claude', `codex:${CODEX_ID}`, '--wait'],
        {
          env,
          input: 'hi',
        },
      );
      expect(nonJson.status).toBe(1);
      expect(nonJson.stderr).toContain('polling failed 5 times in a row');
      expect(nonJson.stderr).not.toContain('SyntaxError');

      mode = 'unknown';
      const unknown = await runBash(
        paths.script,
        ['send', 'claude', `codex:${CODEX_ID}`, '--wait'],
        {
          env,
          input: 'hi',
        },
      );
      expect(unknown.status).toBe(1);
      expect(unknown.stderr).toContain('polling failed 5 times in a row');

      mode = 'read-retry';
      readCalls = 0;
      acked = false;
      const retryOk = await runBash(
        paths.script,
        ['send', 'claude', `codex:${CODEX_ID}`, '--wait'],
        {
          env,
          input: 'hi',
        },
      );
      expect(retryOk.status).toBe(0);
      expect(retryOk.stdout).toContain('recovered answer');
      expect(readCalls).toBe(2);
      expect(acked).toBe(true);

      mode = 'read-fail';
      readCalls = 0;
      acked = false;
      const readFail = await runBash(
        paths.script,
        ['send', 'claude', `codex:${CODEX_ID}`, '--wait'],
        { env, input: 'hi' },
      );
      expect(readFail.status).toBe(1);
      expect(readFail.stderr).toContain('verdict read failed 5 times in a row');
      expect(readFail.stderr).toContain('busy');
      expect(readFail.stderr.match(/busy/g)).toHaveLength(1);
      expect(readFail.stderr).toMatch(/bash "[^"]*forge\.sh" read-verdict claude ex-wait-bad/);
      expect(acked).toBe(false);
    },
    D7_TIMEOUT_MS,
  );

  it('prints curl error text once when read-verdict fails at the transport level (E2)', async () => {
    const home = tempDir('forge-sh-wait-curl-err-');
    let readCalls = 0;
    const srv = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/agent/holds-link') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ holdsLink: false, cwdMatch: 1 }));
        return;
      }
      if (url.pathname === '/agent/message') {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ relayed: true, exchangeId: 'ex-wait-curl' }));
        return;
      }
      if (url.pathname === '/agent/exchange') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ state: 'completed', hasVerdict: true }));
        return;
      }
      if (url.pathname === '/agent/read-verdict') {
        readCalls += 1;
        req.socket.destroy();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const paths = writeClient(home, srv.url);
    const env = {
      CLAUDE_CODE_SESSION_ID: CLAUDE_ID,
      FORGE_EXCHANGE_POLL_MS: '10',
      FORGE_EXCHANGE_TIMEOUT_SECONDS: FAILURE_COUNT_DEADLINE_SECONDS,
    };
    const res = await runBash(paths.script, ['send', 'claude', `codex:${CODEX_ID}`, '--wait'], {
      env,
      input: 'hi',
    });
    expect(res.status).toBe(1);
    expect(readCalls).toBe(5);
    expect(res.stderr).toContain('verdict read failed 5 times in a row');
    expect(res.stderr).toMatch(/curl: \(\d+\)/);
    expect(res.stderr.match(/curl: \(\d+\)/g)).toHaveLength(1);
  });

  it('prints curl error text once when /agent/exchange poll fails at the transport level (F4)', async () => {
    const home = tempDir('forge-sh-poll-curl-err-');
    let pollCalls = 0;
    const srv = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/agent/holds-link') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ holdsLink: false, cwdMatch: 1 }));
        return;
      }
      if (url.pathname === '/agent/message') {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ relayed: true, exchangeId: 'ex-poll-curl' }));
        return;
      }
      if (url.pathname === '/agent/exchange') {
        pollCalls += 1;
        req.socket.destroy();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const paths = writeClient(home, srv.url);
    const env = {
      CLAUDE_CODE_SESSION_ID: CLAUDE_ID,
      FORGE_EXCHANGE_POLL_MS: '10',
      FORGE_EXCHANGE_TIMEOUT_SECONDS: FAILURE_COUNT_DEADLINE_SECONDS,
    };
    const res = await runBash(paths.script, ['send', 'claude', `codex:${CODEX_ID}`, '--wait'], {
      env,
      input: 'hi',
    });
    expect(res.status).toBe(1);
    expect(pollCalls).toBe(5);
    expect(res.stderr).toContain('polling failed 5 times in a row');
    expect(res.stderr).toMatch(/curl: \(\d+\)/);
    expect(res.stderr.match(/curl: \(\d+\)/g)).toHaveLength(1);
  });

  it('continues with /dev/null when mktemp fails for EX_ERR (F4)', async () => {
    const home = tempDir('forge-sh-mktemp-fail-');
    const fakeBin = tempDir('forge-sh-fake-bin-');
    const counterFile = path.join(fakeBin, 'count');
    fs.writeFileSync(counterFile, '0', 'utf8');
    const mktempPath = path.join(fakeBin, 'mktemp');
    fs.writeFileSync(
      mktempPath,
      [
        '#!/bin/sh',
        `COUNT_FILE="${counterFile.replaceAll('\\', '/')}"`,
        'N="$(cat "$COUNT_FILE")"',
        'N=$((N + 1))',
        'printf "%s" "$N" > "$COUNT_FILE"',
        'if [ "$N" -ge 2 ]; then exit 1; fi',
        'exec /usr/bin/mktemp "$@"',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const srv = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/agent/holds-link') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ holdsLink: false, cwdMatch: 1 }));
        return;
      }
      if (url.pathname === '/agent/message') {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ relayed: true, exchangeId: 'ex-mktemp-ok' }));
        return;
      }
      if (url.pathname === '/agent/exchange') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ state: 'completed', hasVerdict: true }));
        return;
      }
      if (url.pathname === '/agent/read-verdict') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok without ex_err');
        return;
      }
      if (url.pathname === '/agent/ack-verdict') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ acknowledged: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const paths = writeClient(home, srv.url);
    const env = {
      CLAUDE_CODE_SESSION_ID: CLAUDE_ID,
      FORGE_EXCHANGE_POLL_MS: '10',
      FORGE_EXCHANGE_TIMEOUT_SECONDS: '5',
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`,
    };
    const res = await runBash(paths.script, ['send', 'claude', `codex:${CODEX_ID}`, '--wait'], {
      env,
      input: 'hi',
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('ok without ex_err');
    expect(res.stderr).not.toContain('ambiguous redirect');
    expect(res.stderr).not.toContain(': No such file or directory');
  });
});
