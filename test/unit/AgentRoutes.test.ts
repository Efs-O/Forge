import { execFile } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  inject,
  it,
  vi,
} from 'vitest';
import {
  busPaths,
  clearExchange,
  replyFile,
  waitForReply,
  writeQuestion,
  type BusPaths,
} from '../../src/agentMesh/bus/agentBus';
import { AgentRoutes } from '../../src/backend/agentRoutes';
import { AgentBoardStore } from '../../src/agentMesh/board/agentBoardStore';
import type { AgentRelayResult } from '../../src/backend/agentRoutesDeps';
import type { WaitingVerdict } from '../../src/agentMesh/state/verdictArtifact';
import { InboundAgentChatNotOpenError } from '../../src/agentMesh/links/inboundAgentRouting';
import { PendingAgentReplies } from '../../src/agentMesh/links/pendingAgentReplies';
import { windowEndpointPath } from '../../src/agentMesh/bus/windowEndpoints';
import { TEST_BASH } from '../support/bash';
import { findFreeLoopbackPort, listenLoopback } from '../support/listenLoopback';

const TOKEN = 'f'.repeat(64);

function gitBashPath(windowsPath: string): string {
  const match = /^([A-Za-z]):[\\/](.*)$/u.exec(windowsPath);
  if (!match) return windowsPath.replace(/\\/gu, '/');
  return `/${match[1].toLowerCase()}/${match[2].replace(/\\/gu, '/')}`;
}

/** Keep MSYS's /tmp mount alive until the whole Vitest run ends. */
function gitBashEnvironment(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const runDir = inject('tempGuardRunDir');
  return {
    ...process.env,
    ...overrides,
    ...(process.platform === 'win32' ? { TEMP: runDir, TMP: runDir } : {}),
    TMPDIR: process.platform === 'win32' ? gitBashPath(runDir) : runDir,
  };
}

let home: string;
let paths: BusPaths;
let accepted: string[];
let acceptedOptions: unknown[];
/** Ids the route released from hold — a steer may only start after its last guard. */
let released: string[];
/** Queued message id → sender, for the stub inbox's `cancel`. */
let queuedFrom: Map<string, string>;
let full: boolean;
let routes: AgentRoutes;
let server: http.Server;
let base: string;
let focused: boolean;

beforeAll(async () => {
  home = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'forge-agent-routes-'));
  server = http.createServer((req, res) => void routes.handle(req, res));
  const port = await listenLoopback(server);
  base = `http://127.0.0.1:${port}`;
});

beforeEach(async () => {
  await fs.promises.rm(home, { recursive: true, force: true });
  await fs.promises.mkdir(home, { recursive: true });
  paths = busPaths(home);
  accepted = [];
  acceptedOptions = [];
  released = [];
  queuedFrom = new Map();
  full = false;
  focused = true;
  routes = new AgentRoutes({
    paths: () => paths,
    isFocused: () => focused,
    inbox: {
      accept: (prompt, from, _front, options) => {
        if (full) return undefined;
        accepted.push(prompt);
        acceptedOptions.push(options);
        const id = `m${accepted.length}`;
        queuedFrom.set(id, from ?? '');
        return { position: accepted.length, id };
      },
      cancel: (from, id) => {
        let n = 0;
        for (const [qid, qfrom] of queuedFrom) {
          if (qfrom === from && (id === 'all' || qid === id)) n += Number(queuedFrom.delete(qid));
        }
        return n;
      },
      release: (id: string) => (released.push(id), true),
      isQueued: () => false,
    },
    token: TOKEN,
    configuredModels: () => ['alpha', 'beta'],
  });
  routes.setEnabled(true);
  routes.onListening(base);
});

afterEach(() => {
  routes.dispose();
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await fs.promises.rm(home, { recursive: true, force: true });
});

/** An inbox that records prompts and cancels nothing. */
function stubInbox() {
  return {
    accept: (p: string, _from?: string, _front?: boolean, options?: Record<string, unknown>) => (
      accepted.push(p),
      acceptedOptions.push(options),
      { position: accepted.length, id: `m${accepted.length}` }
    ),
    cancel: () => 0,
    release: (id: string) => (released.push(id), true),
    // The dispatch pass `release` runs takes the steer, so the stub says it
    // started. The one test that needs the other answer builds its own inbox.
    isQueued: () => false,
  };
}

async function post(
  route: string,
  body: string,
  { token = TOKEN, type = 'text/plain' }: { token?: string | null; type?: string } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'Content-Type': type };
  if (token !== null) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${base}${route}`, { method: 'POST', headers, body });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('endpoint.json', () => {
  it('is published with the url and token, and removed on dispose', () => {
    const ep = JSON.parse(fs.readFileSync(paths.endpoint, 'utf8'));
    expect(ep).toMatchObject({ url: base, token: TOKEN });
    expect(fs.existsSync(windowEndpointPath(paths.root, routes.windowId))).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(paths.endpoint).mode & 0o777).toBe(0o600);
    }
    routes.dispose();
    expect(fs.existsSync(paths.endpoint)).toBe(false);
    expect(fs.existsSync(windowEndpointPath(paths.root, routes.windowId))).toBe(false);
  });

  it('answers holds-link only for a valid kind-specific session id', async () => {
    const held = new AgentRoutes({
      paths: () => paths,
      token: TOKEN,
      inbox: stubInbox(),
      holdsLink: (sender) => sender.kind === 'codex',
    });
    held.setEnabled(true);
    held.onListening(base);
    routes = held;
    try {
      const good = await fetch(
        `${base}/agent/holds-link?kind=codex&sessionId=00000000-0000-4000-8000-000000000071`,
        { headers: { Authorization: `Bearer ${TOKEN}` } },
      );
      expect(await good.json()).toEqual({ holdsLink: true, cwdMatch: 0 });
      const bad = await fetch(`${base}/agent/holds-link?kind=codex&sessionId=bad`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      expect(bad.status).toBe(400);
    } finally {
      held.dispose();
    }
  });

  it('reports an open chat on holds-link only when conversation_id is supplied', async () => {
    const holdsChat = vi.fn((conversationId: string) => conversationId === 'open-chat');
    const held = new AgentRoutes({
      paths: () => paths,
      token: TOKEN,
      inbox: stubInbox(),
      holdsLink: () => true,
      holdsChat,
    });
    held.setEnabled(true);
    held.onListening(base);
    routes = held;
    const headers = { headers: { Authorization: `Bearer ${TOKEN}` } };
    const read = async (conversationId?: string) => {
      const query = new URLSearchParams({
        kind: 'codex',
        sessionId: '00000000-0000-4000-8000-000000000071',
        ...(conversationId === undefined ? {} : { conversation_id: conversationId }),
      });
      const res = await fetch(`${base}/agent/holds-link?${query}`, headers);
      return (await res.json()) as Record<string, unknown>;
    };
    try {
      expect(await read()).toStrictEqual({ holdsLink: true, cwdMatch: 0 });
      expect(await read('open-chat')).toStrictEqual({
        holdsLink: true,
        cwdMatch: 0,
        holdsChat: true,
        closedChat: false,
      });
      expect(await read('archived-chat')).toStrictEqual({
        holdsLink: true,
        cwdMatch: 0,
        holdsChat: false,
        closedChat: false,
      });
      expect(await read('unknown-chat')).toStrictEqual({
        holdsLink: true,
        cwdMatch: 0,
        holdsChat: false,
        closedChat: false,
      });
      expect(holdsChat).toHaveBeenCalledTimes(3);
    } finally {
      held.dispose();
    }
  });

  it('strictly validates board read and wait cursors', async () => {
    const store = new AgentBoardStore({ root: home, board: 'repo' });
    const current = new AgentRoutes({
      paths: () => paths,
      token: TOKEN,
      inbox: stubInbox(),
      board: { forRoot: async () => store },
    });
    current.setEnabled(true);
    current.onListening(base);
    routes = current;
    const identity = 'kind=codex&sessionId=00000000-0000-4000-8000-000000000071&cwd=%2Frepo';
    try {
      for (const [field, route] of [
        ['since_seq', 'read'],
        ['after', 'wait-poll'],
      ] as const) {
        for (const value of ['-1', '1.5', 'nope']) {
          const response = await fetch(
            `${base}/agent/board/${route}?${identity}&${field}=${value}`,
            {
              headers: { Authorization: `Bearer ${TOKEN}` },
            },
          );
          expect(response.status).toBe(400);
        }
        const empty = await fetch(`${base}/agent/board/${route}?${identity}&${field}=`, {
          headers: { Authorization: `Bearer ${TOKEN}` },
        });
        expect(empty.status).toBe(200);
      }
    } finally {
      current.dispose();
    }
  });

  it("answers cwdMatch with the workspace root's length only for a folder inside it", async () => {
    const root = path.join(home, 'repo');
    const held = new AgentRoutes({
      paths: () => paths,
      token: TOKEN,
      inbox: stubInbox(),
      workspaceRoot: root,
      holdsLink: () => false,
    });
    held.setEnabled(true);
    held.onListening(base);
    routes = held;
    const match = async (cwd: string) => {
      const query = new URLSearchParams({
        kind: 'claude',
        sessionId: '00000000-0000-4000-8000-000000000072',
        cwd,
      });
      const res = await fetch(`${base}/agent/holds-link?${query}`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      return ((await res.json()) as { cwdMatch: number }).cwdMatch;
    };
    try {
      expect(await match(root)).toBe(path.resolve(root).length);
      expect(await match(path.join(root, 'src', 'deep'))).toBe(path.resolve(root).length);
      expect(await match(path.join(home, 'repo-other'))).toBe(0);
      expect(await match(home)).toBe(0);
      expect(await match('repo')).toBe(0);
    } finally {
      held.dispose();
    }
  });

  it('matches a folder reported through the symlinked workspace resolved (macOS /var)', async () => {
    const real = path.join(home, 'real-repo');
    const linked = path.join(home, 'linked-repo');
    fs.mkdirSync(path.join(real, 'src'), { recursive: true });
    fs.symlinkSync(real, linked, 'junction');
    const held = new AgentRoutes({
      paths: () => paths,
      token: TOKEN,
      inbox: stubInbox(),
      workspaceRoot: linked,
      holdsLink: () => false,
    });
    held.setEnabled(true);
    held.onListening(base);
    routes = held;
    try {
      const query = new URLSearchParams({
        kind: 'claude',
        sessionId: '00000000-0000-4000-8000-000000000073',
        cwd: fs.realpathSync.native(path.join(real, 'src')),
      });
      const res = await fetch(`${base}/agent/holds-link?${query}`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      expect(await res.json()).toEqual({ holdsLink: false, cwdMatch: path.resolve(linked).length });
    } finally {
      held.dispose();
    }
  });

  it("is never removed when another window's token is in it", () => {
    fs.writeFileSync(paths.endpoint, JSON.stringify({ url: 'x', token: 'other' }));
    routes.dispose();
    expect(fs.existsSync(paths.endpoint)).toBe(true);
  });

  it('follows agent_bus.enabled on refresh', () => {
    routes.setEnabled(false);
    expect(fs.existsSync(paths.endpoint)).toBe(false);
    routes.setEnabled(true);
    expect(fs.existsSync(paths.endpoint)).toBe(true);
  });

  it('lets an unfocused window take the endpoint only when no live window owns it', () => {
    routes.dispose();
    // Another live window (this test process) owns it: an unfocused window leaves it.
    const other = {
      windowId: '00000000-0000-4000-8000-000000000042',
      url: 'http://127.0.0.1:1',
      token: 'o'.repeat(64),
      pid: process.pid,
    };
    fs.writeFileSync(paths.endpoint, JSON.stringify(other));
    focused = false;
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      isFocused: () => focused,
    });
    routes.setEnabled(true);
    routes.onListening(base);
    expect(JSON.parse(fs.readFileSync(paths.endpoint, 'utf8'))).toMatchObject({
      token: other.token,
    });

    focused = true;
    routes.claim();
    expect(JSON.parse(fs.readFileSync(paths.endpoint, 'utf8'))).toMatchObject({
      url: base,
      token: TOKEN,
    });

    // Unfocused: keeps its own file rather than withdrawing it.
    focused = false;
    routes.claim();
    expect(JSON.parse(fs.readFileSync(paths.endpoint, 'utf8'))).toMatchObject({ token: TOKEN });

    // An unreadable file has no owner, so even an unfocused window replaces it.
    fs.writeFileSync(paths.endpoint, JSON.stringify({ url: 'other', token: 'other' }));
    routes.claim();
    expect(JSON.parse(fs.readFileSync(paths.endpoint, 'utf8'))).toMatchObject({ token: TOKEN });
  });
});

describe('auth and limits', () => {
  it('answers 401 without a token or with a wrong one, and queues nothing', async () => {
    expect((await post('/agent/message?from=x', 'hi', { token: null })).status).toBe(401);
    expect((await post('/agent/message?from=x', 'hi', { token: 'e'.repeat(64) })).status).toBe(401);
    expect((await post('/agent/message?from=x', 'hi', { token: 'short' })).status).toBe(401);
    expect(accepted).toEqual([]);
  });

  it('answers 404 while disabled, even with the token', async () => {
    routes.setEnabled(false);
    expect((await post('/agent/message?from=x', 'hi')).status).toBe(404);
  });

  it('rejects an oversized text, a bad sender and a bad id with 400', async () => {
    const oversized = await post('/agent/message?from=x', 'a'.repeat(16_001));
    expect(oversized.status).toBe(400);
    expect(oversized.body).toEqual({ error: 'text is 16001 chars; the limit is 16000' });
    expect((await post('/agent/message?from=x', 'a'.repeat(16_000))).status).toBe(202);
    expect((await post('/agent/message?from=%3Cscript%3E', 'hi')).status).toBe(400);
    expect((await post('/agent/message', 'hi')).status).toBe(400);
    expect((await post('/agent/message?from=x', '   ')).status).toBe(400);
    const badPeerOrigin = await post('/agent/message?from=x&from_conversation=bad%2Fid', 'hi');
    expect(badPeerOrigin.status).toBe(400);
    expect(badPeerOrigin.body).toEqual({
      error: 'from_conversation: message: must be 1-128 chars: letters, digits, . _ -',
    });
    expect((await post('/agent/reply?id=..%2Fx', 'hi')).status).toBe(400);
    expect((await post('/agent/message', '{', { type: 'application/json' })).status).toBe(400);
  });

  it('answers 429 when the inbox is full', async () => {
    full = true;
    expect((await post('/agent/message?from=x', 'hi')).status).toBe(429);
  });
});

describe('routes', () => {
  it('answers 404 for say --to a chat not open here and accepts an open chat', async () => {
    const sender = { kind: 'codex' as const, sessionId: '00000000-0000-4000-8000-000000000001' };
    const target = {
      conversationId: 'open-chat',
      title: 'Open chat',
      sender: { ...sender, title: 'Codex session' },
      link: {
        ...sender,
        cwd: '/workspace',
        title: 'Codex session',
        linkedAt: 1,
        lastUsedAt: 1,
        origin: 'first-inbound' as const,
      },
    };
    const resolveInboundAgent = vi.fn(async (_sender, selection) => {
      if (selection.conversationId === 'elsewhere')
        throw new InboundAgentChatNotOpenError(selection.conversationId);
      return target;
    });
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      workspaceRoot: '/workspace',
      pendingReplies: new PendingAgentReplies(paths.root),
      resolveInboundAgent,
    });
    routes.setEnabled(true);
    routes.onListening(base);
    const identity = encodeURIComponent(JSON.stringify(sender));
    const missing = await post(
      `/agent/message?from=codex&conversation_id=elsewhere&sender=${identity}`,
      'hello',
    );
    expect(missing).toEqual({
      status: 404,
      body: {
        error:
          'Forge chat "elsewhere" is not open in this window. If it is open in another Forge window, send from a session linked there.',
      },
    });
    const open = await post(
      `/agent/message?from=codex&conversation_id=open-chat&sender=${identity}`,
      'hello',
    );
    expect(open.status).toBe(202);
    expect(open.body).toMatchObject({ conversationId: 'open-chat', title: 'Open chat' });
    expect(resolveInboundAgent).toHaveBeenCalledTimes(2);
  });

  it('records a peer writer only against the accepted destination chat', async () => {
    routes.dispose();
    const recordPeerWriter = vi.fn();
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: {
        accept: (_prompt, _from, _front, _options) => ({ position: 1, id: 'peer-message' }),
        cancel: () => 0,
        release: () => true,
        isQueued: () => false,
      },
      resolveChatTarget: (_from, selection) =>
        selection.conversationId
          ? { ok: true, conversationId: selection.conversationId, title: 'Receiver' }
          : { ok: false, status: 404, error: 'no selected conversation' },
      recordPeerWriter,
      token: TOKEN,
    });
    routes.setEnabled(true);
    routes.onListening(base);

    const response = await post(
      '/agent/message?from=peer%20Sender&conversation_id=receiver-chat&from_conversation=sender-chat',
      'A reply target.',
    );
    expect(response.status).toBe(202);
    expect(recordPeerWriter).toHaveBeenCalledWith('receiver-chat', {
      id: 'sender-chat',
      title: 'peer Sender',
    });
  });

  describe('the bounded startup receipt a peer send asks for', () => {
    /** Routes whose inbox hands back the settle callback instead of running a
     *  turn, so the test decides what this window knows about startup, and when. */
    function receiptRoutes(
      onAccept: (options: Record<string, unknown> | undefined) => void,
      extra: Record<string, unknown> = {},
    ): void {
      routes.dispose();
      routes = new AgentRoutes({
        paths: () => paths,
        inbox: {
          accept: (_prompt, _from, _front, options) => {
            onAccept(options as Record<string, unknown> | undefined);
            return { position: 1, id: 'm-receipt' };
          },
          cancel: () => 0,
          release: () => true,
          isQueued: () => false,
        },
        resolveChatTarget: (_from, selection) =>
          selection.conversationId
            ? { ok: true, conversationId: selection.conversationId, title: 'Receiver' }
            : { ok: false, status: 404, error: 'no selected conversation' },
        token: TOKEN,
        ...extra,
      });
      routes.setEnabled(true);
      routes.onListening(base);
    }

    it('answers the same 202, beside its inbox id, with the receipt the window proved', async () => {
      let settle: ((receipt: unknown) => void) | undefined;
      receiptRoutes((options) => {
        settle = (options as { onAdmission?: (receipt: unknown) => void })?.onAdmission;
      });
      const inFlight = post(
        '/agent/message?from=peer%20Sender&conversation_id=receiver-chat&from_conversation=sender-chat&wait_for_admission=true',
        'Run the eval.',
      );
      await vi.waitFor(() => expect(typeof settle).toBe('function'));
      settle?.({ kind: 'admitted' });

      const response = await inFlight;
      expect(response.status).toBe(202);
      expect(response.body).toMatchObject({
        id: 'm-receipt',
        conversationId: 'receiver-chat',
        admission: { kind: 'admitted' },
      });
    });

    it('says pending when the target is still coming up, and stops waiting at the bound', async () => {
      const handed: (Record<string, unknown> | undefined)[] = [];
      receiptRoutes((options) => void handed.push(options), { admissionWaitMs: 25 });
      const started = Date.now();
      const response = await post(
        '/agent/message?from=peer%20Sender&conversation_id=receiver-chat&from_conversation=sender-chat&wait_for_admission=true',
        'Run the eval.',
      );
      const took = Date.now() - started;

      expect(response.status).toBe(202);
      // The message stays accepted; only this window stopped looking. A slow
      // startup that finishes after the bound is never reported as a refusal.
      expect(response.body.admission).toEqual({ kind: 'pending' });
      expect(response.body.id).toBe('m-receipt');
      expect(took).toBeGreaterThanOrEqual(20);
      expect(took).toBeLessThan(3_000);
      // The answer is out, so the callback this window attached is let go: the
      // message may sit in that queue, or run, for minutes, and must not keep
      // this request's closure — and its socket — alive for any of it.
      expect(handed[0]).toBeDefined();
      expect(handed[0]?.onAdmission).toBeUndefined();
    });

    it("carries the receiving window's own reason when startup refused before admitting", async () => {
      let settle: ((receipt: unknown) => void) | undefined;
      receiptRoutes((options) => {
        settle = (options as { onAdmission?: (receipt: unknown) => void })?.onAdmission;
      });
      const inFlight = post(
        '/agent/message?from=peer%20Sender&conversation_id=receiver-chat&from_conversation=sender-chat&wait_for_admission=true',
        'Run the eval.',
      );
      await vi.waitFor(() => expect(typeof settle).toBe('function'));
      settle?.({ kind: 'refused', error: 'Multi is serving another chat' });

      const response = await inFlight;
      expect(response.status).toBe(202);
      expect(response.body.admission).toEqual({
        kind: 'refused',
        error: 'Multi is serving another chat',
      });
    });

    it('lets a sender that gave up mid-wait go, and keeps its own answer intact', async () => {
      let settle: ((receipt: unknown) => void) | undefined;
      receiptRoutes(
        (options) => {
          settle = (options as { onAdmission?: (receipt: unknown) => void })?.onAdmission;
        },
        { admissionWaitMs: 5_000 },
      );
      const controller = new AbortController();
      const abandoned = fetch(
        `${base}/agent/message?from=peer%20Sender&conversation_id=receiver-chat` +
          '&from_conversation=sender-chat&wait_for_admission=true',
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'text/plain' },
          body: 'Run the eval.',
          signal: controller.signal,
        },
      ).then(
        (res) => res.json(),
        (error: unknown) => error,
      );
      await vi.waitFor(() => expect(typeof settle).toBe('function'));
      controller.abort();

      // The sender is gone but the message was accepted, so this window carries
      // on: a late settle must not throw into the turn, and the next send still
      // gets its own receipt rather than the dead one.
      expect(() => settle?.({ kind: 'admitted' })).not.toThrow();
      expect(await abandoned).toMatchObject({ name: 'AbortError' });

      let settleNext: ((receipt: unknown) => void) | undefined;
      receiptRoutes((options) => {
        settleNext = (options as { onAdmission?: (receipt: unknown) => void })?.onAdmission;
      });
      const following = post(
        '/agent/message?from=peer%20Sender&conversation_id=receiver-chat&from_conversation=sender-chat&wait_for_admission=true',
        'And the follow-up.',
      );
      await vi.waitFor(() => expect(typeof settleNext).toBe('function'));
      settleNext?.({ kind: 'claimed' });
      expect((await following).body.admission).toEqual({ kind: 'claimed' });
    });

    it('does not wait for a sender that named no peer chat, and answers at once', async () => {
      receiptRoutes(() => undefined, { admissionWaitMs: 250 });
      const started = Date.now();
      const response = await post(
        '/agent/message?from=codex&conversation_id=receiver-chat&wait_for_admission=true',
        'Run the eval.',
      );

      expect(response.status).toBe(202);
      expect(response.body).not.toHaveProperty('admission');
      expect(Date.now() - started).toBeLessThan(250);
    });

    it('refuses a wait_for_admission that is not a boolean, before queueing anything', async () => {
      const response = await post(
        '/agent/message?from=peer%20Sender&conversation_id=receiver-chat&from_conversation=sender-chat&wait_for_admission=maybe',
        'Run the eval.',
      );
      expect(response.status).toBe(400);
      expect(JSON.stringify(response.body)).toContain('wait_for_admission must be true or false');
      expect(accepted).toHaveLength(0);
    });

    it('keeps the old answer, byte for byte, for an ordinary peer send', async () => {
      const seen: (Record<string, unknown> | undefined)[] = [];
      receiptRoutes((options) => void seen.push(options), { admissionWaitMs: 25 });
      const response = await post(
        '/agent/message?from=peer%20Sender&conversation_id=receiver-chat&from_conversation=sender-chat',
        'A reply target.',
      );
      expect(response.status).toBe(202);
      expect(response.body).not.toHaveProperty('admission');
      expect(seen).toHaveLength(1);
      expect(seen[0]).not.toHaveProperty('onAdmission');
    });
  });

  it('refuses a --new at an unrecoverable cap with 409 and the reasons, queueing nothing', async () => {
    // The lie this closes: the route used to answer 202 for a message `drain()`
    // could never deliver, because the 202 is the last thing the caller sees.
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      configuredModels: () => ['alpha', 'beta'],
      chatCapBlockers: (options) => {
        // A `--new` asks for both: the tab it needs, and the model its chat would
        // run on, so the answer can charge the new chat to that model's server.
        expect(options).toEqual({ activate: true, newChat: true });
        return [
          'Forge cannot open a new chat — 7 running a turn, 5 bound to a remote chat. Close or archive a chat in that window, then send again. This message was not queued.',
        ];
      },
    });
    routes.setEnabled(true);
    routes.onListening(base);
    const response = await post('/agent/message?from=codex&new_chat=true', 'start a phase');
    expect(response.status).toBe(409);
    expect(response.body.error).toContain('7 running a turn');
    expect(response.body.error).toContain('5 bound to a remote chat');
    expect(response.body.error).toContain('not queued');
    // No id, and nothing in the inbox: the sender is not left holding a message
    // it believes is pending.
    expect(response.body).not.toHaveProperty('id');
    expect(accepted).toEqual([]);
  });

  it('accepts a --new when a slot can be freed, and never pre-flights an ordinary message', async () => {
    let asked = 0;
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      configuredModels: () => ['alpha', 'beta'],
      chatCapBlockers: () => {
        asked++;
        return [];
      },
    });
    routes.setEnabled(true);
    routes.onListening(base);
    const fresh = await post('/agent/message?from=codex&new_chat=true', 'start a phase');
    expect(fresh.status).toBe(202);
    expect(fresh.body).toMatchObject({ id: expect.any(String) });
    expect(asked).toBe(1);

    // Only `--new` needs a tab, so only `--new` pays for the question.
    const ordinary = await post('/agent/message?from=codex', 'follow-up');
    expect(ordinary.status).toBe(202);
    expect(asked).toBe(1);
  });

  it('opens a --new chat at once, names it in the 202, and queues into it', async () => {
    const asked: unknown[] = [];
    const options: unknown[] = [];
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: {
        accept: (prompt, _from, _front, messageOptions) => (
          accepted.push(prompt),
          options.push(messageOptions),
          { position: accepted.length, id: `m${accepted.length}` }
        ),
        cancel: () => 0,
        release: () => false,
        isQueued: () => false,
      },
      token: TOKEN,
      configuredModels: () => ['alpha', 'beta'],
      chatCapBlockers: () => [],
      openBusChat: async (open) => {
        asked.push(open);
        return { ok: true, id: 'worker-1', title: 'Codex: start a phase' };
      },
    });
    routes.setEnabled(true);
    routes.onListening(base);
    const response = await post(
      '/agent/message?from=forge-x&new_chat=true&model=alpha&title=Worker%20one',
      'start a phase',
    );
    expect(response.status).toBe(202);
    // The sender learns which chat its worker is in from the same call that
    // opened it; the answer before this one could only say "queued".
    expect(response.body).toMatchObject({
      conversationId: 'worker-1',
      title: 'Codex: start a phase',
      id: expect.any(String),
    });
    expect(asked).toEqual([{ sender: 'forge-x', model: 'alpha', title: 'Worker one' }]);
    // The drain must deliver into that chat, not open another, so the chat is
    // named and the pin it already applied is dropped — the same model is not
    // asked for twice before the turn even starts. `newChat` stays set on
    // purpose: it is the marker that says this message still needs a turn of its
    // own, so a turn started in that chat while this one was being admitted
    // cannot swallow the owner's first message as a mid-turn tell.
    expect(options).toEqual([
      { newChat: true, targetConversationId: 'worker-1', title: 'Worker one' },
    ]);
  });

  it('answers 409 with the chat a failed pin left behind, and queues nothing', async () => {
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      configuredModels: () => ['alpha', 'beta'],
      chatCapBlockers: () => [],
      openBusChat: async () => ({ ok: false, id: 'worker-9', error: 'model load refused' }),
    });
    routes.setEnabled(true);
    routes.onListening(base);
    const response = await post('/agent/message?from=forge-x&new_chat=true&model=alpha', 'go');
    expect(response.status).toBe(409);
    // The id is in the sentence because the chat exists either way, and the
    // owner has to be able to find the empty one to close it.
    expect(response.body.error).toContain('worker-9');
    expect(response.body.error).toContain('model load refused');
    expect(response.body).not.toHaveProperty('id');
    expect(accepted).toEqual([]);
  });

  it('asks the cap before opening anything, so a full window opens no chat', async () => {
    let opened = 0;
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      configuredModels: () => ['alpha', 'beta'],
      chatCapBlockers: () => [
        'Forge cannot open a new chat — 7 running a turn. Close or archive a chat in that window, then send again. This message was not queued.',
      ],
      openBusChat: async () => {
        opened++;
        return { ok: true, id: 'x', title: 'x' };
      },
    });
    routes.setEnabled(true);
    routes.onListening(base);
    const response = await post('/agent/message?from=forge-x&new_chat=true', 'go');
    expect(response.status).toBe(409);
    expect(opened).toBe(0);
    expect(accepted).toEqual([]);
  });

  it('refuses an unknown model or an overlong title before opening a chat', async () => {
    let opened = 0;
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      configuredModels: () => ['alpha', 'beta'],
      chatCapBlockers: () => [],
      openBusChat: async () => {
        opened++;
        return { ok: true, id: 'x', title: 'x' };
      },
    });
    routes.setEnabled(true);
    routes.onListening(base);
    const badModel = await post('/agent/message?from=forge-x&new_chat=true&model=nope', 'go');
    expect(badModel.status).toBe(400);
    expect(badModel.body.error).toContain('alpha, beta');
    // A name longer than a chat can be is refused here rather than truncated by
    // whichever window happens to receive the message.
    const badTitle = await post(
      `/agent/message?from=forge-x&new_chat=true&title=${'t'.repeat(81)}`,
      'go',
    );
    expect(badTitle.status).toBe(400);
    expect(badTitle.body.error).toContain('title');
    expect(opened).toBe(0);
    expect(accepted).toEqual([]);
  });

  it('turns a message into a labelled prompt (text or JSON)', async () => {
    const plain = await post('/agent/message?from=forge-dd', 'hello');
    expect(plain).toEqual({ status: 202, body: { queued: 1, id: 'm1' } });
    const json = await post('/agent/message', JSON.stringify({ from: 'codex', text: 'yo' }), {
      type: 'application/json',
    });
    expect(json.status).toBe(202);
    expect(accepted[0]).toContain('**forge-dd says:**\n\nhello');
    expect(accepted[1]).toContain('**codex says:**\n\nyo');
  });

  // Finding 7 (2026-11-17): the sender's own prompt used to promise an automatic
  // answer even when this window has no way to reach that session — a Claude
  // session on another machine, or a Copilot session at all. The route asks the
  // window and writes the honest footer.
  it('tells a sender whose session is not live here to read the verdict instead', async () => {
    const sender = { kind: 'claude' as const, sessionId: '00000000-0000-4000-8000-000000000001' };
    const target = {
      conversationId: 'open-chat',
      title: 'Open chat',
      sender: { ...sender, title: 'Claude session' },
      link: {
        ...sender,
        cwd: '/workspace',
        title: 'Claude session',
        linkedAt: 1,
        lastUsedAt: 1,
        origin: 'first-inbound' as const,
      },
    };
    const senderIsLive = vi.fn(() => false);
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      workspaceRoot: '/workspace',
      pendingReplies: new PendingAgentReplies(paths.root),
      resolveInboundAgent: async () => target,
      senderIsLive,
    });
    routes.setEnabled(true);
    routes.onListening(base);
    const identity = encodeURIComponent(JSON.stringify(sender));
    const response = await post(`/agent/message?from=claude&sender=${identity}`, 'review this');
    expect(response.status).toBe(202);
    expect(senderIsLive).toHaveBeenCalledWith(expect.objectContaining({ title: 'Claude session' }));
    expect(accepted[0]).toContain(
      'From Claude session "Claude session". That session is not running on this machine, so your final answer is kept for it to read later (forge.sh read-verdict).',
    );
    expect(accepted[0]).not.toContain('delivered to it automatically');
  });

  it('accepts a configured model and a fresh-chat target', async () => {
    const response = await post(
      '/agent/message',
      JSON.stringify({ from: 'codex', text: 'new phase', model: 'alpha', new_chat: true }),
      { type: 'application/json' },
    );
    expect(response.status).toBe(202);
    expect(acceptedOptions[0]).toEqual({ model: 'alpha', newChat: true });
  });

  it('names the resolved Forge chat in the accepted-message response', async () => {
    const options: unknown[] = [];
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: {
        accept: (_prompt, _from, _front, messageOptions) => (
          options.push(messageOptions),
          { position: 1, id: 'm1' }
        ),
        cancel: () => 0,
        release: () => false,
        isQueued: () => false,
      },
      token: TOKEN,
      resolveChatTarget: (_from, selection) => ({
        ok: true,
        conversationId: selection.conversationId ?? 'running-chat',
        title: 'Q6 investigation',
      }),
    });
    routes.setEnabled(true);
    routes.onListening(base);

    const response = await post(
      '/agent/message?from=codex&to_running=true',
      'continue the investigation',
    );

    expect(response).toEqual({
      status: 202,
      body: {
        queued: 1,
        id: 'm1',
        conversationId: 'running-chat',
        title: 'Q6 investigation',
      },
    });
    expect(options[0]).toMatchObject({ targetConversationId: 'running-chat' });
  });

  it('reports a steer that found no running Forge turn', async () => {
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      resolveChatTarget: () => ({
        ok: true,
        conversationId: 'sender-chat',
        title: 'Codex: task',
      }),
      steerGuard: () => undefined,
      interruptForge: async () => ({
        steered: false,
        // An idle chat is not `blocked`: the route releases the held steer to
        // run as its own turn. Only a card, a moved chain, or a gone chat is.
        reason: 'Forge chat "Codex: task" (sender-chat) is not streaming',
      }),
    });
    routes.setEnabled(true);
    routes.onListening(base);

    expect(await post('/agent/message?from=codex&to=forge&priority=steer', 'stop')).toEqual({
      status: 202,
      body: {
        queued: expect.any(Number),
        id: expect.any(String),
        steered: false,
        // The stub inbox says the dispatch pass `release` runs took the message,
        // which is this window's proof a turn began: `turnStarted` is the field a
        // peer sender reads to tell "started now" from "waiting in the queue".
        turnStarted: true,
        reason: 'Forge chat "Codex: task" (sender-chat) is not streaming',
      },
    });
  });

  it('says the steer only queued when the released message is still waiting', async () => {
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: {
        accept: (prompt) => (accepted.push(prompt), { position: accepted.length, id: 'm1' }),
        cancel: () => 0,
        release: (id: string) => (released.push(id), true),
        // Its chat is mid-turn over here, so the pass left the message in the
        // queue: the sender must not be told a turn started.
        isQueued: () => true,
      },
      token: TOKEN,
      resolveChatTarget: () => ({ ok: true, conversationId: 'sender-chat', title: 'Codex: task' }),
      steerGuard: () => undefined,
      interruptForge: async () => ({
        steered: false,
        reason:
          'Forge chat "Codex: task" (sender-chat) is mid-turn but has no streaming turn to stop',
      }),
    });
    routes.setEnabled(true);
    routes.onListening(base);

    expect(await post('/agent/message?from=codex&to=forge&priority=steer', 'stop')).toEqual({
      status: 202,
      body: {
        queued: expect.any(Number),
        id: 'm1',
        steered: false,
        turnStarted: false,
        reason:
          'Forge chat "Codex: task" (sender-chat) is mid-turn but has no streaming turn to stop',
      },
    });
    // Released, not withdrawn: it runs when that chat frees up.
    expect(released).toEqual(['m1']);
  });

  it('refuses a steer this window cannot interrupt, and queues nothing', async () => {
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      resolveChatTarget: () => ({ ok: true, conversationId: 'sender-chat', title: 'Codex: task' }),
    });
    routes.setEnabled(true);
    routes.onListening(base);
    const response = await post('/agent/message?from=codex&to=forge&priority=steer', 'stop');
    // Without an interrupt handler this window answers a steer the way it
    // answers a plain send — "queued" — and the sender would report an
    // interruption that nothing here was ever going to make.
    expect(response.status).toBe(409);
    expect(response.body.error).toContain('cannot steer');
    expect(accepted).toEqual([]);
  });

  it('takes the message back when the chat is waiting for the owner, and refuses', async () => {
    const cancelled: string[] = [];
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: {
        accept: (prompt, _from, _front, options) => (
          accepted.push(prompt),
          acceptedOptions.push(options),
          { position: accepted.length, id: `m${accepted.length}` }
        ),
        cancel: (_from, id) => (cancelled.push(id), 1),
        release: (id: string) => (released.push(id), true),
        isQueued: () => false,
      },
      token: TOKEN,
      resolveChatTarget: () => ({ ok: true, conversationId: 'sender-chat', title: 'Codex: task' }),
      steerGuard: () => undefined,
      // The sender checked the chat list a tool round ago; this window answers
      // from the card that is actually out, and says so with `blocked`.
      interruptForge: async () => ({
        steered: false,
        blocked: true,
        reason: 'Forge chat "Codex: task" is waiting for the owner\'s approval',
      }),
    });
    routes.setEnabled(true);
    routes.onListening(base);
    const response = await post('/agent/message?from=codex&to=forge&priority=steer', 'stop');
    expect(response.status).toBe(409);
    expect(response.body.error).toContain("waiting for the owner's approval");
    expect(response.body.error).toContain('Nothing was queued');
    // It was accepted before the interrupt was attempted, so the route has to
    // take it back: left in the inbox it would run in front of a question the
    // owner has not answered.
    expect(cancelled).toEqual(['m1']);
    expect(accepted).toEqual(['**codex says:**\n\nstop']);
    // The steer was accepted HELD, and released once: a held message the
    // guard refused cannot have been started by the drain, so the withdrawal
    // above is a certainty rather than a race.
    expect(acceptedOptions[0]).toMatchObject({ hold: true });
    expect(released).toEqual([]);
  });

  it('refuses a steer whose chain has moved on, before its message is queued', async () => {
    const epochs: (number | undefined)[] = [];
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      resolveChatTarget: () => ({ ok: true, conversationId: 'sender-chat', title: 'Codex: task' }),
      steerGuard: (_conversationId, _title, expectedEpoch) => {
        epochs.push(expectedEpoch);
        return expectedEpoch === 7
          ? undefined
          : `Forge chat "Codex: task" is on a different chain now (epoch 9, you read ${expectedEpoch}); read it again before steering`;
      },
      interruptForge: async () => ({
        steered: true,
        conversationId: 'sender-chat',
        title: 'Codex: task',
      }),
    });
    routes.setEnabled(true);
    routes.onListening(base);
    const stale = await post(
      '/agent/message?from=codex&to=forge&priority=steer&steer_epoch=5',
      'stop',
    );
    expect(stale.status).toBe(409);
    expect(stale.body.error).toContain('different chain');
    expect(stale.body.error).toContain('Nothing was queued');
    // The whole point: `accept` can start the drain in the same tick, so a steer
    // cancelled afterwards is not reliably withdrawn.
    expect(accepted).toEqual([]);
    const current = await post(
      '/agent/message?from=codex&to=forge&priority=steer&steer_epoch=7',
      'stop',
    );
    expect(current.status).toBe(202);
    expect(epochs).toEqual([5, 7]);
    expect(accepted).toHaveLength(1);
    // The accepted steer is held until its LAST guard passes, then released:
    // the queue may not start the turn the guard is still deciding on.
    expect(acceptedOptions[0]).toMatchObject({ hold: true });
    expect(released).toEqual(['m1']);
  });

  it('refuses a steer_epoch that is not a number, and queues nothing', async () => {
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      resolveChatTarget: () => ({ ok: true, conversationId: 'sender-chat', title: 'Codex: task' }),
      steerGuard: () => undefined,
      interruptForge: async () => ({
        steered: true,
        conversationId: 'sender-chat',
        title: 'Codex: task',
      }),
    });
    routes.setEnabled(true);
    routes.onListening(base);
    const response = await post(
      '/agent/message?from=codex&to=forge&priority=steer&steer_epoch=recent',
      'stop',
    );
    expect(response.status).toBe(400);
    expect(response.body.error).toContain('steer_epoch');
    expect(accepted).toEqual([]);
  });

  it('refuses a steer this window cannot resolve or guard, before accepting it', async () => {
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      resolveChatTarget: () => ({ ok: true, conversationId: 'sender-chat', title: 'Codex: task' }),
      interruptForge: async () => ({ steered: true, conversationId: 'sender-chat', title: 'x' }),
      // No steerGuard: this window cannot say what chain the steer was
      // written against, and after acceptance no answer could honestly say
      // "nothing was queued", so the refusal happens before `accept`.
    });
    routes.setEnabled(true);
    routes.onListening(base);
    const response = await post(
      '/agent/message?from=codex&to=forge&priority=steer&steer_epoch=5',
      'stop',
    );
    expect(response.status).toBe(409);
    expect(String(response.body.error)).toContain('cannot say which chat a steer would reach');
    expect(String(response.body.error)).toContain('Nothing was queued');
    expect(accepted).toEqual([]);
  });

  it('refuses a steer whose chain moved between the guard and the interrupt', async () => {
    const seenEpochs: (number | undefined)[] = [];
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      resolveChatTarget: () => ({ ok: true, conversationId: 'sender-chat', title: 'Codex: task' }),
      // The guard passes, and the owner's own message lands in the microtask
      // between the guard finishing and the message being accepted — the
      // exact window that made the pre-accept-only check a race.
      steerGuard: async () => {
        // A microtask yield instead of a 0 ms timer: the guard being
        // asynchronous is all this test needs from it.
        await Promise.resolve();
        return undefined;
      },
      // The backstop must carry the epoch the sender read, not drop it: that
      // is the only way the moved chain is caught while the message is held.
      interruptForge: async (_from, _id, expectedEpoch) => {
        seenEpochs.push(expectedEpoch);
        return {
          steered: false,
          blocked: true,
          reason: 'Forge chat "Codex: task" is on a different chain now (epoch 9, you read 5)',
        };
      },
    });
    routes.setEnabled(true);
    routes.onListening(base);
    const response = await post(
      '/agent/message?from=codex&to=forge&priority=steer&steer_epoch=5',
      'stop',
    );
    expect(response.status).toBe(409);
    expect(String(response.body.error)).toContain('different chain');
    expect(String(response.body.error)).toContain('Nothing was queued');
    expect(seenEpochs).toEqual([5]);
    // Held, refused, withdrawn: it was never started, and never released.
    expect(accepted).toHaveLength(1);
    expect(acceptedOptions[0]).toMatchObject({ hold: true });
    expect(released).toEqual([]);
  });

  it('names the chat a full inbox left behind, so the owner can find it', async () => {
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: {
        accept: () => undefined,
        cancel: () => 0,
        release: () => false,
        isQueued: () => false,
      },
      token: TOKEN,
      chatCapBlockers: () => [],
      openBusChat: async () => ({ ok: true, id: 'worker-3', title: 'Codex: go' }),
    });
    routes.setEnabled(true);
    routes.onListening(base);
    const response = await post('/agent/message?from=forge-x&new_chat=true', 'go');
    expect(response.status).toBe(429);
    // The chat was opened before the inbox was asked, so the refusal names the
    // empty tab it left: otherwise a retry opens a second one behind it.
    expect(response.body.error).toContain('worker-3');
    expect(response.body.error).toContain('open and empty');
  });

  it('passes --unattended through as an inbox option', async () => {
    const response = await post('/agent/message?from=codex&unattended=true', 'audit');
    expect(response.status).toBe(202);
    expect(acceptedOptions[0]).toEqual({ unattended: true });
  });

  it('passes unattended job identity through as inbox options', async () => {
    const response = await post(
      '/agent/message?from=codex&unattended=true&job_id=nightly-job&job_name=Nightly%20review',
      'audit',
    );
    expect(response.status).toBe(202);
    expect(acceptedOptions[0]).toEqual({
      unattended: true,
      jobId: 'nightly-job',
      jobName: 'Nightly review',
    });
  });

  it('requires unattended=true for job identity with the exact route error', async () => {
    const response = await post('/agent/message?from=codex&job_id=nightly-job', 'audit');
    expect(response).toEqual({
      status: 400,
      body: { error: 'job_id and job_name are only accepted with unattended=true' },
    });
    expect(accepted).toEqual([]);
  });

  it('validates both job identity fields as non-empty strings of at most 200 characters', async () => {
    for (const query of [
      '&job_id=',
      `&job_id=${'x'.repeat(201)}`,
      '&job_name=',
      `&job_name=${'x'.repeat(201)}`,
    ]) {
      const response = await post(`/agent/message?from=codex&unattended=true${query}`, 'audit');
      expect(response.status).toBe(400);
    }
    expect(accepted).toEqual([]);
  });

  it('rejects an unknown model with the configured valid names', async () => {
    const response = await post('/agent/message?from=codex&model=missing', 'nope');
    expect(response.status).toBe(400);
    expect(response.body.error).toContain('unknown model "missing"');
    expect(response.body.error).toContain('alpha, beta');
    expect(accepted).toEqual([]);
  });

  it('validates new_chat as a boolean', async () => {
    const response = await post('/agent/message?from=codex&new_chat=maybe', 'nope');
    expect(response.status).toBe(400);
    expect(accepted).toEqual([]);
  });

  it("cancel withdraws only the sender's own queued messages (F3)", async () => {
    await post('/agent/message?from=claude', 'one');
    await post('/agent/message?from=claude', 'two');
    await post('/agent/message?from=codex', 'three');
    expect(await post('/agent/cancel?from=codex&id=m1', '')).toEqual({
      status: 404,
      body: { error: 'no queued message m1 from "codex": unknown, already started, or not yours' },
    });
    expect(await post('/agent/cancel?from=claude&id=m1', '')).toEqual({
      status: 200,
      body: { cancelled: 1 },
    });
    expect((await post('/agent/cancel?from=claude&id=m1', '')).status).toBe(404);
    expect((await post('/agent/cancel?from=claude', '')).status).toBe(400);
    expect(await post('/agent/cancel?from=claude&id=all', '')).toEqual({
      status: 200,
      body: { cancelled: 1 },
    });
    expect([...queuedFrom.keys()]).toEqual(['m3']);
  });

  it('reads the query when the body claims form data and is empty (audit F7)', async () => {
    await post('/agent/message?from=claude', 'one');
    await post('/agent/message?from=claude', 'two');
    // The request an agent types itself instead of running forge.sh: fields in
    // the query string, and a POST whose Content-Type claims form data while
    // its body is empty (curl sets that Content-Type for `-d ''`). The form
    // branch read only the body, so the `from` the request did send went
    // missing and the error blamed the one field that was there (audit F7).
    const noId = await post('/agent/cancel?from=claude', '', {
      type: 'application/x-www-form-urlencoded',
    });
    expect(noId.status).toBe(400);
    expect(noId.body.error).toContain('id is required');
    expect(noId.body.error).not.toContain('from must be');
    const cancelled = await post('/agent/cancel?from=claude&id=m1', '', {
      type: 'application/x-www-form-urlencoded',
    });
    expect(cancelled).toEqual({ status: 200, body: { cancelled: 1 } });
  });

  it('delivers a reply to the waiting question, and the exchange leaves only the shipped files', async () => {
    writeQuestion(paths, 'fg1-abc', 's', 'q');
    const waiting = waitForReply(paths, 'fg1-abc', 5_000, undefined, 10);
    const res = await post('/agent/reply?id=fg1-abc', 'the answer');
    expect(res).toEqual({ status: 200, body: { delivered: true } });
    await expect(waiting).resolves.toBe('the answer');
    clearExchange(paths, 'fg1-abc');
    // The ledger's CI row (AGENT_MESSAGING_PLAN.md): a new durable artifact in
    // the bus folder must get a ledger row and cleanup before this passes.
    expect(fs.readdirSync(paths.root).sort()).toEqual([
      'README.md',
      'endpoint.json',
      'endpoints',
      'forge-mesh-mcp.mjs',
      'forge.sh',
      'inbox',
      'outbox',
    ]);
    expect(fs.readdirSync(paths.inbox)).toEqual([]);
    expect(fs.readdirSync(paths.outbox)).toEqual([]);
  });

  it('says so when a reply reaches a question nobody is waiting on (audit F7)', async () => {
    // `reply` answered `delivered: true` for any well-formed id, whether or not
    // Forge was still waiting for it. The question file is withdrawn the moment
    // the ask ends (answered, timed out or aborted) and swept after 24 h, and
    // nothing reads a reply file after that, so the caller kept an answer that
    // had nowhere to go. It is not written either: the ledger row for the reply
    // outbox says a finished exchange leaves nothing behind.
    const res = await post('/agent/reply?id=nobody-waits', 'the answer');
    expect(res).toEqual({
      status: 200,
      body: { accepted: true, live: false, note: expect.stringContaining('not waiting') },
    });
    expect(fs.existsSync(replyFile(paths, 'nobody-waits'))).toBe(false);
    // The waiting case still answers the way a caller that has an answer to
    // deliver needs: the question file is the record that someone is polling.
    writeQuestion(paths, 'fg3-def', 's', 'q');
    expect(await post('/agent/reply?id=fg3-def', 'the answer')).toEqual({
      status: 200,
      body: { delivered: true },
    });
    clearExchange(paths, 'fg3-def');
  });

  it('refuses other methods and paths', async () => {
    const get = await fetch(`${base}/agent/message`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(get.status).toBe(405);
    expect((await post('/agent/other', 'x')).status).toBe(404);
  });
});

describe('POST /agent/stop', () => {
  function install(
    stopForge: NonNullable<ConstructorParameters<typeof AgentRoutes>[0]['stopForge']>,
  ): void {
    routes.dispose();
    routes = new AgentRoutes({ paths: () => paths, inbox: stubInbox(), token: TOKEN, stopForge });
    routes.setEnabled(true);
    routes.onListening(base);
  }

  it('stops the resolved default target and returns its chat details', async () => {
    const stopForge = vi.fn(async (from: string, conversationId: string | undefined) => {
      expect(from).toBe('claude');
      expect(conversationId).toBeUndefined();
      return { ok: true as const, conversationId: 'default-chat', title: 'Claude run' };
    });
    install(stopForge);

    expect(await post('/agent/stop?from=claude', '')).toEqual({
      status: 200,
      body: { stopped: true, conversationId: 'default-chat', title: 'Claude run' },
    });
    expect(stopForge).toHaveBeenCalledOnce();
  });

  it('returns 409 for an idle chat and 404 for a closed chat or exchange id', async () => {
    const stopForge = vi.fn(async (_from: string, conversationId: string | undefined) => {
      if (conversationId === 'closed')
        return {
          ok: false as const,
          status: 404 as const,
          error:
            'Forge chat "closed" is not open in this window. If it is open in another Forge window, send from a session linked there.',
        };
      if (conversationId === 'exchange-1')
        return {
          ok: false as const,
          status: 404 as const,
          error: '"exchange-1" is an exchange id, not a chat id: its chat is --to owner',
        };
      return {
        ok: false as const,
        status: 409 as const,
        error: 'Forge chat "Idle" (idle-chat) is not streaming',
      };
    });
    install(stopForge);

    expect((await post('/agent/stop?from=codex&conversation_id=idle-chat', '')).status).toBe(409);
    expect((await post('/agent/stop?from=codex&conversation_id=closed', '')).status).toBe(404);
    expect((await post('/agent/stop?from=codex&conversation_id=exchange-1', '')).status).toBe(404);
    expect(stopForge).toHaveBeenCalledTimes(3);
  });

  it('requires the token and POST', async () => {
    install(async () => ({ ok: true, conversationId: 'chat', title: 'Chat' }));
    expect((await post('/agent/stop?from=claude', '', { token: null })).status).toBe(401);
    const response = await fetch(`${base}/agent/stop?from=claude`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(response.status).toBe(405);
  });
});

describe('POST /agent/reload', () => {
  const reloadText =
    'Reloading the window for "Qwen_fine_tuning". Run who or status in a few seconds to see it back.';
  const claudeSessionId = '8635a8e0-0b34-4fd7-a12a-3f9a6a800000';
  const busyText =
    'forge.sh: that window has running turns: Maya [nightly], Untitled. ' +
    'Run reload again with --force to reload anyway.';

  function install(
    prepareReload: NonNullable<ConstructorParameters<typeof AgentRoutes>[0]['prepareReload']>,
    reloadWindow: NonNullable<ConstructorParameters<typeof AgentRoutes>[0]['reloadWindow']>,
    rememberClaudeReopen?: NonNullable<
      ConstructorParameters<typeof AgentRoutes>[0]['rememberClaudeReopen']
    >,
  ): void {
    routes.dispose();
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      prepareReload,
      reloadWindow,
      ...(rememberClaudeReopen ? { rememberClaudeReopen } : {}),
    });
    routes.setEnabled(true);
    routes.onListening(base);
  }

  async function reload(conversationId: string, force = false, sessionId?: string) {
    const response = await fetch(
      `${base}/agent/reload?from=codex&conversation_id=${conversationId}${force ? '&force=true' : ''}${sessionId === undefined ? '' : `&reopen_claude_session=${encodeURIComponent(sessionId)}`}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}` },
      },
    );
    return { status: response.status, body: await response.text() };
  }

  it('reloads an idle window after returning the success text', async () => {
    const prepareReload = vi.fn(async () => ({
      ok: true as const,
      workspaceFolderName: 'Qwen_fine_tuning',
    }));
    const reloadWindow = vi.fn(async () => undefined);
    install(prepareReload, reloadWindow);

    const response = await reload('chat-a');
    expect(response.status).toBe(200);
    expect(response.body).toBe(`${reloadText}\n`);
    expect(prepareReload).toHaveBeenCalledWith('codex', 'chat-a', false);
    expect(reloadWindow).toHaveBeenCalledOnce();
  });

  it('refuses running turns with the exact text and does not reload', async () => {
    const prepareReload = vi.fn(async () => ({
      ok: false as const,
      status: 409,
      error: busyText,
    }));
    const reloadWindow = vi.fn(async () => undefined);
    install(prepareReload, reloadWindow);

    expect(await reload('chat-a')).toEqual({ status: 409, body: `${busyText}\n` });
    expect(reloadWindow).not.toHaveBeenCalled();
  });

  it('remembers a valid Claude id before reloading and returns the exact text', async () => {
    const calls: string[] = [];
    const prepareReload = vi.fn(async () => ({
      ok: true as const,
      workspaceFolderName: 'Qwen_fine_tuning',
    }));
    const rememberClaudeReopen = vi.fn(async (id: string) => {
      calls.push(`remember:${id}`);
    });
    const reloadWindow = vi.fn(async () => {
      calls.push('reload');
    });
    install(prepareReload, reloadWindow, rememberClaudeReopen);

    const response = await reload('chat-a', false, claudeSessionId);
    expect(response.status).toBe(200);
    expect(response.body).toBe(
      `Reloading the window for "Qwen_fine_tuning". Claude session ${claudeSessionId} reopens there after the reload; it stays idle until a message wakes it. Run who or status in a few seconds to see it back.\n`,
    );
    expect(rememberClaudeReopen).toHaveBeenCalledWith(claudeSessionId);
    expect(calls).toEqual([`remember:${claudeSessionId}`, 'reload']);
  });

  it('rejects a non-UUID Claude id with the exact error', async () => {
    const prepareReload = vi.fn(async () => ({
      ok: true as const,
      workspaceFolderName: 'Qwen_fine_tuning',
    }));
    const reloadWindow = vi.fn(async () => undefined);
    const rememberClaudeReopen = vi.fn(async () => undefined);
    install(prepareReload, reloadWindow, rememberClaudeReopen);

    const response = await reload('chat-a', false, '../x');
    expect(response.status).toBe(400);
    expect(response.body).toBe(
      '{"error":"reopen_claude_session must be a Claude Code session id (a UUID)"}',
    );
    expect(prepareReload).not.toHaveBeenCalled();
    expect(rememberClaudeReopen).not.toHaveBeenCalled();
    expect(reloadWindow).not.toHaveBeenCalled();
  });

  it('returns 500 and does not reload when the Claude id cannot be remembered', async () => {
    const prepareReload = vi.fn(async () => ({
      ok: true as const,
      workspaceFolderName: 'Qwen_fine_tuning',
    }));
    const reloadWindow = vi.fn(async () => undefined);
    const rememberClaudeReopen = vi.fn(async () => {
      throw new Error('workspace state unavailable');
    });
    install(prepareReload, reloadWindow, rememberClaudeReopen);

    const response = await reload('chat-a', false, claudeSessionId);
    expect(response.status).toBe(500);
    expect(response.body).toBe(
      `Could not remember Claude Code session ${claudeSessionId} for reload.\n`,
    );
    expect(reloadWindow).not.toHaveBeenCalled();
  });

  it('reloads running turns when force is true', async () => {
    const prepareReload = vi.fn(async (_from: string, _id: string, force: boolean) =>
      force
        ? { ok: true as const, workspaceFolderName: 'Qwen_fine_tuning' }
        : { ok: false as const, status: 409, error: busyText },
    );
    const reloadWindow = vi.fn(async () => undefined);
    install(prepareReload, reloadWindow);

    const response = await reload('chat-a', true);
    expect(response.status).toBe(200);
    expect(response.body).toBe(`${reloadText}\n`);
    expect(prepareReload).toHaveBeenCalledWith('codex', 'chat-a', true);
    expect(reloadWindow).toHaveBeenCalledOnce();
  });

  it('returns the stop unknown-chat error without reloading', async () => {
    const prepareReload = vi.fn(async () => ({
      ok: false as const,
      status: 404,
      error:
        'Forge chat "missing" is not open in this window. If it is open in another Forge window, send from a session linked there.',
    }));
    const reloadWindow = vi.fn(async () => undefined);
    install(prepareReload, reloadWindow);

    expect(await reload('missing')).toEqual({
      status: 404,
      body: 'Forge chat "missing" is not open in this window. If it is open in another Forge window, send from a session linked there.\n',
    });
    expect(reloadWindow).not.toHaveBeenCalled();
  });
});

/** Run the shipped client the way another agent would. Async: the routes
 *  answer from this same process, so a blocking spawn would deadlock. */
function runClient(
  args: string[],
  input: string,
  env: Record<string, string> = {},
  timeoutMs = 20_000,
  cwd?: string,
): Promise<{ code: number; out: string }> {
  return runClientDetailed(args, input, env, timeoutMs, cwd).then(({ code, stdout, stderr }) => ({
    code,
    out: stdout + stderr,
  }));
}

function runClientDetailed(
  args: string[],
  input: string,
  env: Record<string, string> = {},
  timeoutMs = 20_000,
  cwd?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const bash = TEST_BASH!;
  return new Promise((resolve) => {
    const child = execFile(
      bash,
      [paths.script.replace(/\\/g, '/'), ...args],
      { timeout: timeoutMs, env: gitBashEnvironment(env), cwd },
      (err, stdout, stderr) => {
        const code = err ? ((err as { code?: number }).code ?? 1) : 0;
        resolve({ code: typeof code === 'number' ? code : 1, stdout, stderr });
      },
    );
    child.stdin?.end(input);
  });
}

describe.skipIf(!TEST_BASH)('forge.sh against the routes', () => {
  // Needs a bash that can read this OS's paths and has curl (Git Bash on
  // Windows, not WSL's). Skipped, not failed, where there is none.
  let usable = false;
  beforeAll(async () => {
    const probe = path.join(os.tmpdir(), `forge-bash-probe-${process.pid}`);
    fs.writeFileSync(probe, '');
    const bash = TEST_BASH;
    usable =
      !!bash &&
      (await new Promise<boolean>((resolve) =>
        execFile(
          bash,
          ['-c', 'test -f "$1" && command -v curl >/dev/null', '_', probe.replace(/\\/g, '/')],
          { timeout: 10_000, env: gitBashEnvironment() },
          (err) => resolve(!err),
        ),
      ));
    fs.rmSync(probe, { force: true });
  });

  function installClientRoutes(deps: ConstructorParameters<typeof AgentRoutes>[0]): void {
    routes.dispose();
    routes = new AgentRoutes(deps);
    routes.setEnabled(true);
    routes.onListening(base);
  }

  it('say starts a message and reply answers a question', async (ctx) => {
    if (!usable) ctx.skip();
    const said = await runClient(['say', 'claude-review'], 'hello Forge\n');
    expect(said, said.out).toMatchObject({ code: 0 });
    expect(accepted[0]).toContain('**claude-review says:**\n\nhello Forge');
    expect(said.out).toContain('"id":"m1"');
    const cancelled = await runClient(['cancel', 'claude-review', 'm1'], '');
    expect(cancelled.out).toContain('"cancelled":1');
    expect((await runClient(['cancel', 'claude-review', 'm1'], '')).code).toBe(1);

    writeQuestion(paths, 'fg2-abc', 's', 'q');
    const replied = await runClient(['reply', 'fg2-abc'], 'pong\n');
    expect(replied.out).toContain('"delivered":true');
    await expect(waitForReply(paths, 'fg2-abc', 1_000, undefined, 10)).resolves.toBe('pong\n');
  }, 30_000);

  it('reload sends the chat id and force flag, and refuses malformed ids like stop', async (ctx) => {
    if (!usable) ctx.skip();
    const prepareReload = vi.fn(async (_from: string, _id: string, force: boolean) =>
      force
        ? { ok: true as const, workspaceFolderName: 'Qwen_fine_tuning' }
        : { ok: false as const, status: 409, error: 'must force' },
    );
    const env = { CODEX_SESSION_ID: '00000000-0000-4000-8000-000000000001' };
    const reloadWindow = vi.fn(async () => undefined);
    const remembered: string[] = [];
    const rememberClaudeReopen = vi.fn(async (sessionId: string) => {
      remembered.push(sessionId);
    });
    installClientRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      holdsChat: (conversationId) => conversationId === 'chat-a',
      prepareReload,
      reloadWindow,
      rememberClaudeReopen,
    });

    const success = await runClient(['reload', 'codex', '--to', 'chat-a', '--force'], '', env);
    expect(success).toEqual({
      code: 0,
      out: 'Reloading the window for "Qwen_fine_tuning". Run who or status in a few seconds to see it back.\n',
    });
    expect(prepareReload).toHaveBeenCalledWith('codex', 'chat-a', true);
    expect(reloadWindow).toHaveBeenCalledOnce();

    // B1: `--to` is a chat id or name now. "bad/id" matches no chat and is not
    // id-shaped, so it is refused by name; this window lists no chats (its
    // deps have no `chats`, so /agent/chats answers 404 and counts as 0).
    const malformed = await runClient(['reload', 'codex', '--to', 'bad/id'], '', env);
    expect(malformed.code).toBe(2);
    expect(malformed.out).toBe(
      'forge.sh: No chat named "bad/id". No reachable window lists any chats.\n',
    );
    expect(prepareReload).toHaveBeenCalledOnce();

    const claudeSessionId = '8635a8e0-0b34-4fd7-a12a-3f9a6a800000';
    const reopened = await runClient(
      ['reload', 'codex', '--to', 'chat-a', '--force', '--reopen-claude', claudeSessionId],
      '',
      env,
    );
    expect(reopened.code).toBe(0);
    expect(reopened.out).toBe(
      `Reloading the window for "Qwen_fine_tuning". Claude session ${claudeSessionId} reopens there after the reload; it stays idle until a message wakes it. Run who or status in a few seconds to see it back.\n`,
    );
    expect(rememberClaudeReopen).toHaveBeenCalledWith(claudeSessionId);
    expect(remembered).toEqual([claudeSessionId]);

    const badClaudeId = await runClientDetailed(
      ['reload', 'codex', '--to', 'chat-a', '--reopen-claude', 'abc'],
      '',
      env,
    );
    expect(badClaudeId.code).toBe(2);
    expect(badClaudeId.stderr).toBe("forge.sh: bad Claude session id 'abc'\n");

    const repeatedFlag = await runClientDetailed(
      [
        'reload',
        'codex',
        '--to',
        'chat-a',
        '--reopen-claude',
        claudeSessionId,
        '--reopen-claude',
        claudeSessionId,
      ],
      '',
      env,
    );
    expect(repeatedFlag.code).toBe(2);
    expect(repeatedFlag.stderr).toContain('forge.sh reload');
  }, 30_000);

  it('who prints bracketed and quoted titles and continues past an older JSON window', async (ctx) => {
    if (!usable) ctx.skip();
    const oldWindowId = '00000000-0000-4000-8000-000000000091';
    const textWindowId = '00000000-0000-4000-8000-000000000092';
    const oldWindow = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        '{"participants":[{"session":"old","attachment":"linked","activity":"idle","detail":"old"}]}',
      );
    });
    const textWindow = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('claude · Job "Maya engine update" [maya-update]\tlinked\tbusy\tMaya [nightly]\n');
    });
    const oldPort = await listenLoopback(oldWindow);
    const textPort = await listenLoopback(textWindow);
    const endpointText = (windowId: string, port: number) =>
      JSON.stringify(
        { windowId, url: `http://127.0.0.1:${port}`, token: TOKEN, pid: process.pid },
        null,
        2,
      );
    fs.rmSync(path.join(paths.root, 'endpoints'), { recursive: true, force: true });
    fs.mkdirSync(path.join(paths.root, 'endpoints'), { recursive: true });
    fs.writeFileSync(
      path.join(paths.root, 'endpoints', `${oldWindowId}.json`),
      endpointText(oldWindowId, oldPort),
    );
    fs.writeFileSync(
      path.join(paths.root, 'endpoints', `${textWindowId}.json`),
      endpointText(textWindowId, textPort),
    );
    try {
      const result = await runClient(['who'], '');
      expect(result.code, result.out).toBe(0);
      expect(result.out).toContain(`window ${oldWindowId} runs an older Forge`);
      expect(result.out).toContain('claude · Job "Maya engine update" [maya-update]');
      expect(result.out).toContain('Maya [nightly]');
      expect(result.out).not.toContain('old  ');
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => oldWindow.close(() => resolve())),
        new Promise<void>((resolve) => textWindow.close(() => resolve())),
      ]);
    }
  }, 30_000);

  it('send-file uses the authenticated CLI route without accepting a Forge inbox turn', async (ctx) => {
    if (!usable) ctx.skip();
    const validateAgentSender = vi.fn((sender: { kind: string; sessionId: string }) =>
      sender.kind === 'codex' && sender.sessionId === '00000000-0000-4000-8000-000000000001'
        ? { ok: true as const }
        : { ok: false as const, error: 'unknown linked sender' },
    );
    const sendFile = vi.fn(async () => ({ kind: 'sent' as const }));
    installClientRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      validateAgentSender,
      sendFile,
    });
    const source = path.join(home, 'plan with spaces.md');
    const caption = path.join(home, 'caption with spaces.txt');
    fs.writeFileSync(source, '# approved plan\n');
    fs.writeFileSync(caption, 'owner-approved caption 📎\n');

    const sent = await runClient(
      [
        'send-file',
        'codex',
        '--to',
        'sender-chat',
        'plan with spaces.md',
        '--caption-file',
        caption,
      ],
      '',
      { CODEX_SESSION_ID: '00000000-0000-4000-8000-000000000001' },
    );

    expect(sent.code).toBe(0);
    expect(sent.out).toContain('"sent":true');
    expect(validateAgentSender).toHaveBeenCalledWith({
      kind: 'codex',
      sessionId: '00000000-0000-4000-8000-000000000001',
    });
    expect(sendFile).toHaveBeenCalledWith(
      'codex',
      { kind: 'codex', sessionId: '00000000-0000-4000-8000-000000000001' },
      'sender-chat',
      'plan with spaces.md',
      'owner-approved caption 📎\n',
    );
    expect(accepted).toEqual([]);
  }, 30_000);

  it('send-file refuses invalid sender, caption, extra fields, and query parameters before upload', async () => {
    const sendFile = vi.fn(async () => ({ kind: 'sent' as const }));
    installClientRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      validateAgentSender: (sender) =>
        sender.kind === 'codex' && sender.sessionId === '00000000-0000-4000-8000-000000000001'
          ? { ok: true }
          : { ok: false, error: 'unknown linked sender' },
      sendFile,
    });
    const identity = {
      sender_kind: 'codex',
      sender_session_id: '00000000-0000-4000-8000-000000000001',
    };
    const request = (fields: Record<string, unknown>, query = '') =>
      post(`/agent/send-file${query}`, JSON.stringify({ ...identity, ...fields }), {
        type: 'application/json',
      });

    expect(
      (
        await post(
          '/agent/send-file',
          JSON.stringify({ from: 'codex', conversation_id: 'c1', path: 'plan.md' }),
          { token: 'wrong-token', type: 'application/json' },
        )
      ).status,
    ).toBe(401);
    expect(
      (await request({ from: 'mallory', conversation_id: 'c1', path: 'plan.md' })).status,
    ).toBe(400);
    expect(
      (
        await request({
          from: 'codex',
          conversation_id: 'c1',
          path: 'plan.md',
          caption: '📎'.repeat(1025),
        })
      ).status,
    ).toBe(400);
    expect(
      (await request({ from: 'codex', conversation_id: 'c1', path: 'plan.md', chat_id: 'x' }))
        .status,
    ).toBe(400);
    expect(
      (await request({ from: 'codex', conversation_id: 'c1', path: 'plan.md' }, '?chat_id=x'))
        .status,
    ).toBe(400);
    expect(sendFile).not.toHaveBeenCalled();
    expect(accepted).toEqual([]);
  });

  it('say parses --model and --new into the generated request', async (ctx) => {
    if (!usable) ctx.skip();
    const said = await runClient(
      ['say', '--model', 'alpha', '--new', 'claude-review'],
      'new chat\n',
    );
    expect(said.code).toBe(0);
    expect(acceptedOptions[0]).toEqual({ model: 'alpha', newChat: true });
  }, 30_000);

  it('refuses --folder without --new before contacting Forge', async (ctx) => {
    if (!usable) ctx.skip();
    const refused = await runClient(['say', 'codex', '--folder', 'worktree'], 'ignored');
    expect(refused.code).toBe(2);
    expect(refused.out).toBe('forge.sh: --folder requires --new\n');
  }, 30_000);

  it('stop sends no turn text, accepts --to, and exits non-zero for a 409', async (ctx) => {
    if (!usable) ctx.skip();
    const stopped: Array<string | undefined> = [];
    installClientRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      stopForge: async (_from, conversationId) => {
        stopped.push(conversationId);
        if (conversationId === 'idle-chat') {
          return {
            ok: false,
            status: 409,
            error: 'Forge chat "Idle" (idle-chat) is not streaming',
          };
        }
        return {
          ok: true,
          conversationId: conversationId ?? 'default-chat',
          title: 'Bus stop test',
        };
      },
    });
    const env = { CODEX_SESSION_ID: '00000000-0000-4000-8000-000000000001' };

    const defaultStop = await runClient(['stop', 'codex'], 'ignored input', env);
    const targetedStop = await runClient(['stop', 'codex', '--to', 'target-chat'], '', env);
    const idleStop = await runClient(['stop', 'codex', '--to', 'idle-chat'], '', env);

    expect(defaultStop.code).toBe(0);
    expect(defaultStop.out).toContain('"stopped":true');
    expect(targetedStop.code).toBe(0);
    expect(targetedStop.out).toContain('"conversationId":"target-chat"');
    expect(idleStop.code).toBe(1);
    expect(idleStop.out).toContain('not streaming');
    expect(stopped).toEqual([undefined, 'target-chat', 'idle-chat']);
    expect(accepted).toEqual([]);
  }, 30_000);

  it('steer targeting and stop argument errors are checked before a request', async (ctx) => {
    if (!usable) ctx.skip();
    const results = await Promise.all([
      runClient(['steer', 'codex', 'codex', '--to', 'chat'], 'text'),
      runClient(['steer', 'codex', 'forge', '--to', 'chat', '--to-running'], 'text'),
      runClient(['stop', 'codex', 'unexpected'], ''),
    ]);
    expect(results.map((result) => result.code)).toEqual([2, 2, 2]);
    expect(accepted).toEqual([]);
  }, 30_000);

  it('requires the declared kind session variable before an agent say', async (ctx) => {
    if (!usable) ctx.skip();
    const said = await runClient(['say', 'codex'], 'message\n', { CODEX_SESSION_ID: '' });
    expect(said.code).toBe(2);
    expect(said.out).toContain('CODEX_SESSION_ID');
    expect(accepted).toEqual([]);
  }, 30_000);

  it('skips an unreachable window endpoint and posts to the endpoint that holds the session', async (ctx) => {
    if (!usable) ctx.skip();
    const pending = new PendingAgentReplies(paths.root);
    installClientRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      pendingReplies: pending,
      workspaceRoot: '/workspace',
      holdsLink: () => true,
      resolveInboundAgent: async (sender) => ({
        conversationId: 'holder-chat',
        title: 'Holder chat',
        sender: { ...sender, title: 'Codex session' },
        link: {
          ...sender,
          cwd: '/workspace',
          title: 'Codex session',
          linkedAt: 1,
          lastUsedAt: 1,
          origin: 'first-inbound',
        },
      }),
    });
    fs.rmSync(path.join(paths.root, 'endpoints'), { recursive: true, force: true });
    fs.mkdirSync(path.join(paths.root, 'endpoints'), { recursive: true });
    const endpoint = (windowId: string, url: string) => ({
      windowId,
      url,
      token: TOKEN,
      pid: 2_000_000_000,
    });
    fs.writeFileSync(
      path.join(paths.root, 'endpoints', '00000000-0000-4000-8000-000000000001.json'),
      JSON.stringify(
        endpoint('00000000-0000-4000-8000-000000000001', 'http://127.0.0.1:1'),
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(paths.root, 'endpoints', '00000000-0000-4000-8000-000000000002.json'),
      JSON.stringify(endpoint('00000000-0000-4000-8000-000000000002', base), null, 2),
    );
    fs.writeFileSync(
      paths.endpoint,
      JSON.stringify(
        endpoint('00000000-0000-4000-8000-000000000003', 'http://127.0.0.1:1'),
        null,
        2,
      ),
    );

    const said = await runClient(['say', 'codex'], 'check holder routing\n', {
      CODEX_SESSION_ID: '00000000-0000-4000-8000-000000000099',
    });
    expect(said.code, said.out).toBe(0);
    expect(accepted).toHaveLength(1);
    expect(accepted[0]).toContain('check holder routing');
    expect(said.out).toContain('"receipt":"Forge received your message (chat \\"Holder chat\\")"');
  }, 30_000);

  it('routes every read verb to the window holding the sender link, not the focused one', async (ctx) => {
    if (!usable) ctx.skip();
    // Two windows: A holds this session's link, B is `endpoint.json` (the
    // focused one). Every read verb used to read from B, so `status` answered
    // for a window that never held the session — the live defect the owner
    // reported with two windows open: `status claude` said `no chat holds a
    // message from "claude"` while `say --to` reached the right chats.
    routes.dispose();
    const EP_ID = '00000000-0000-4000-8000-0000000000a1';
    const calls: Record<'window-a' | 'window-b', string[]> = {
      'window-a': [],
      'window-b': [],
    };
    const readQueries: string[] = [];
    const windows: http.Server[] = [];
    const listenWindow = async (name: 'window-a' | 'window-b'): Promise<string> => {
      const windowServer = http.createServer((req, res) => {
        const route = new URL(req.url ?? '/', 'http://localhost').pathname;
        calls[name].push(route);
        if (route === '/agent/status' || route === '/agent/view') readQueries.push(req.url ?? '');
        if (route === '/agent/holds-link') {
          res.end(JSON.stringify({ holdsLink: name === 'window-a', cwdMatch: 0 }));
          return;
        }
        if (route === '/agent/status') {
          res.end('State: idle\nQueued from you: 0\n');
          return;
        }
        if (route === '/agent/view') {
          res.end('the latest answer\n');
          return;
        }
        if (route === '/agent/read-verdict') {
          res.end('the full verdict\n');
          return;
        }
        if (route === '/agent/ack-verdict') {
          res.end('{"acknowledged":true}');
          return;
        }
        if (route === '/agent/send-file') {
          res.end('{"sent":true}');
          return;
        }
        res.writeHead(404).end('{"error":"not found"}');
      });
      const port = await listenLoopback(windowServer);
      windows.push(windowServer);
      return `http://127.0.0.1:${port}`;
    };
    const endpoint = (url: string) =>
      JSON.stringify({ windowId: EP_ID, url, token: TOKEN, pid: process.pid }, null, 2);
    try {
      const windowA = await listenWindow('window-a');
      const windowB = await listenWindow('window-b');
      fs.rmSync(path.join(paths.root, 'endpoints'), { recursive: true, force: true });
      fs.mkdirSync(path.join(paths.root, 'endpoints'), { recursive: true });
      // The focused window owns endpoint.json and its own file in endpoints/,
      // so a read that falls back to endpoint.json would land on a window that
      // was already probed for the link. Here that window is B, and the holder
      // is A, so no read goes to either one twice.
      fs.writeFileSync(paths.endpoint, endpoint(windowB));
      fs.writeFileSync(path.join(paths.root, 'endpoints', 'window-a.json'), endpoint(windowA));
      fs.writeFileSync(path.join(paths.root, 'endpoints', 'window-b.json'), endpoint(windowB));
      fs.writeFileSync(path.join(home, 'read-routing-file.md'), 'approved file\n');
      const env = { CODEX_SESSION_ID: '00000000-0000-4000-8000-000000000001' };

      const runs = [
        await runClient(['status', 'codex', '--to', 'chat-1'], '', env),
        await runClient(['view', 'codex', '--to', 'chat-1'], '', env),
        await runClient(['wait', 'codex', '1'], '', env),
        await runClient(['read-verdict', 'codex', 'exchange-1'], '', env),
        await runClient(['ack-verdict', 'codex', 'exchange-1'], '', env),
        await runClient(
          ['send-file', 'codex', '--to', 'chat-1', 'read-routing-file.md'],
          '',
          env,
          20_000,
          home,
        ),
      ];
      const badTarget = await runClient(['status', 'codex', '--to', 'bad/id'], '', env);

      for (const run of runs) expect(run.code, run.out).toBe(0);
      // B1: "bad/id" is refused by name before the shape check — the fake
      // windows answer 404 to /agent/chats, so they list no chats.
      expect(badTarget.code).toBe(2);
      expect(badTarget.out).toContain('No chat named "bad/id"');
      // Every read reached the holder, including `wait`, which polls `status`
      // and then prints `view`.
      for (const route of [
        '/agent/status',
        '/agent/view',
        '/agent/read-verdict',
        '/agent/ack-verdict',
        '/agent/send-file',
      ])
        expect(calls['window-a'], calls['window-a'].join(' ')).toContain(route);
      expect(readQueries).toEqual(
        expect.arrayContaining([
          expect.stringContaining(
            '/agent/status?from=codex&kind=codex&sessionId=00000000-0000-4000-8000-000000000001&conversation_id=chat-1',
          ),
          expect.stringContaining(
            '/agent/view?from=codex&kind=codex&sessionId=00000000-0000-4000-8000-000000000001&conversation_id=chat-1',
          ),
        ]),
      );
      // The focused window was only ever asked whether it holds the link, plus
      // the B1 name lookup: the three --to runs and the refused badTarget each
      // asked it for /agent/chats (404 here, so 0 chats and passthrough). No
      // read went to it, and nothing was refused because of it.
      expect(
        calls['window-b'].every(
          (route) => route === '/agent/holds-link' || route === '/agent/chats',
        ),
      ).toBe(true);
      expect(calls['window-b']).toHaveLength(runs.length + 4);
    } finally {
      fs.rmSync(path.join(paths.root, 'endpoints'), { recursive: true, force: true });
      await Promise.all(
        windows.map(
          (windowServer) => new Promise<void>((resolve) => windowServer.close(() => resolve())),
        ),
      );
    }
  }, 45_000);

  it('routes reload to the window that holds the named chat', async (ctx) => {
    if (!usable) ctx.skip();
    routes.dispose();
    type WindowName = 'window-a' | 'window-b';
    const calls: Record<WindowName, string[]> = { 'window-a': [], 'window-b': [] };
    const holdQueries: string[] = [];
    const reloadQueries: string[] = [];
    let chatHolders = new Set<WindowName>(['window-b']);
    const windows: http.Server[] = [];
    const listenWindow = async (name: WindowName): Promise<string> => {
      const windowServer = http.createServer((req, res) => {
        const requestUrl = new URL(req.url ?? '/', 'http://localhost');
        calls[name].push(`${req.method ?? 'GET'} ${requestUrl.pathname}`);
        if (requestUrl.pathname === '/agent/holds-link') {
          holdQueries.push(requestUrl.search);
          res.end(
            JSON.stringify({
              holdsLink: name === 'window-a',
              cwdMatch: 0,
              holdsChat: chatHolders.has(name),
            }),
          );
          return;
        }
        if (requestUrl.pathname === '/agent/reload' && req.method === 'POST') {
          reloadQueries.push(requestUrl.search);
          res.end('{"reloaded":true}');
          return;
        }
        res.writeHead(404).end('{"error":"not found"}');
      });
      const port = await listenLoopback(windowServer);
      windows.push(windowServer);
      return `http://127.0.0.1:${port}`;
    };
    const endpoint = (windowId: string, url: string) =>
      JSON.stringify({ windowId, url, token: TOKEN, pid: process.pid }, null, 2);
    const endpointDir = path.join(paths.root, 'endpoints');
    const env = { CODEX_SESSION_ID: '00000000-0000-4000-8000-000000000001' };
    try {
      const windowA = await listenWindow('window-a');
      const windowB = await listenWindow('window-b');
      fs.rmSync(endpointDir, { recursive: true, force: true });
      fs.mkdirSync(endpointDir, { recursive: true });
      fs.writeFileSync(paths.endpoint, endpoint('window-b', windowB));
      fs.writeFileSync(path.join(endpointDir, 'window-a.json'), endpoint('window-a', windowA));
      fs.writeFileSync(path.join(endpointDir, 'window-b.json'), endpoint('window-b', windowB));

      const targetInOtherWindow = await runClientDetailed(
        ['reload', 'codex', '--to', 'chat-reload'],
        '',
        env,
      );
      expect(
        targetInOtherWindow.code,
        targetInOtherWindow.stdout + targetInOtherWindow.stderr,
      ).toBe(0);
      expect(targetInOtherWindow.stdout).toContain('{"reloaded":true}');
      // B1 first asks every window for /agent/chats (404 here: an older Forge
      // with 0 chats), so the id-shaped target passes through to holds-link.
      expect(calls['window-a']).toEqual(['GET /agent/chats', 'GET /agent/holds-link']);
      expect(calls['window-b']).toEqual([
        'GET /agent/chats',
        'GET /agent/holds-link',
        'POST /agent/reload',
      ]);
      expect(holdQueries).toEqual([
        expect.stringContaining('conversation_id=chat-reload'),
        expect.stringContaining('conversation_id=chat-reload'),
      ]);
      expect(new URLSearchParams(reloadQueries[0]).get('sender')).toBe(
        JSON.stringify({ kind: 'codex', sessionId: env.CODEX_SESSION_ID }),
      );

      calls['window-a'].length = 0;
      calls['window-b'].length = 0;
      chatHolders = new Set();
      const noHolder = await runClientDetailed(['reload', 'codex', '--to', 'chat-reload'], '', env);
      expect(noHolder.code).toBe(1);
      expect(noHolder.stdout).toBe('');
      expect(noHolder.stderr).toBe('forge.sh: no open Forge window holds chat "chat-reload".\n');
      expect(calls['window-a']).toEqual(['GET /agent/chats', 'GET /agent/holds-link']);
      expect(calls['window-b']).toEqual(['GET /agent/chats', 'GET /agent/holds-link']);

      calls['window-a'].length = 0;
      calls['window-b'].length = 0;
      chatHolders = new Set(['window-a', 'window-b']);
      const multipleHolders = await runClientDetailed(
        ['reload', 'codex', '--to', 'chat-reload'],
        '',
        env,
      );
      expect(multipleHolders.code).toBe(1);
      expect(multipleHolders.stdout).toBe('');
      expect(multipleHolders.stderr).toBe(
        'forge.sh: more than one live Forge window holds chat "chat-reload".\n',
      );
      expect(calls['window-a']).toEqual(['GET /agent/chats', 'GET /agent/holds-link']);
      expect(calls['window-b']).toEqual(['GET /agent/chats', 'GET /agent/holds-link']);

      calls['window-a'].length = 0;
      calls['window-b'].length = 0;
      chatHolders = new Set(['window-a']);
      const targetInSenderWindow = await runClientDetailed(
        ['reload', 'codex', '--to', 'chat-reload'],
        '',
        env,
      );
      expect(
        targetInSenderWindow.code,
        targetInSenderWindow.stdout + targetInSenderWindow.stderr,
      ).toBe(0);
      expect(calls['window-a']).toEqual([
        'GET /agent/chats',
        'GET /agent/holds-link',
        'POST /agent/reload',
      ]);
      expect(calls['window-b']).toEqual(['GET /agent/chats', 'GET /agent/holds-link']);
    } finally {
      fs.rmSync(endpointDir, { recursive: true, force: true });
      await Promise.all(
        windows.map(
          (windowServer) => new Promise<void>((resolve) => windowServer.close(() => resolve())),
        ),
      );
    }
  }, 45_000);

  it('who lists each live window once and skips an unreachable endpoint', async (ctx) => {
    if (!usable) ctx.skip();
    routes.dispose();
    const EP_ID = '00000000-0000-4000-8000-0000000000a1';
    const calls: string[] = [];
    const windows: http.Server[] = [];
    const listenWindow = async (label: string): Promise<string> => {
      const windowServer = http.createServer((req, res) => {
        const requestUrl = new URL(req.url ?? '/', 'http://localhost');
        calls.push(`${label}:${requestUrl.pathname}${requestUrl.search}`);
        const participant = (session: string) => ({
          session,
          attachment: 'linked',
          activity: 'idle',
          detail: `${session} chat`,
        });
        const participants =
          label === 'window-a'
            ? [
                participant('codex · Build'),
                participant('codex · Build'),
                participant('claude · Review'),
              ]
            : [participant('claude · Review'), participant('claude · Review')];
        if (requestUrl.searchParams.get('format') === 'text') {
          res.end(
            participants
              .map(({ session, attachment, activity, detail }) =>
                [session, attachment, activity, detail].join('\t'),
              )
              .join('\n'),
          );
        } else {
          res.end(JSON.stringify({ participants }));
        }
      });
      const port = await listenLoopback(windowServer);
      windows.push(windowServer);
      return `http://127.0.0.1:${port}`;
    };
    const endpoint = (url: string) =>
      JSON.stringify({ windowId: EP_ID, url, token: TOKEN, pid: process.pid }, null, 2);
    const writeEndpoints = (files: Record<string, string>): void => {
      fs.rmSync(path.join(paths.root, 'endpoints'), { recursive: true, force: true });
      fs.mkdirSync(path.join(paths.root, 'endpoints'), { recursive: true });
      for (const [name, url] of Object.entries(files))
        fs.writeFileSync(path.join(paths.root, 'endpoints', `${name}.json`), endpoint(url));
    };
    try {
      const windowA = await listenWindow('window-a');
      const windowB = await listenWindow('window-b');
      writeEndpoints({
        'window-a': windowA,
        'window-b': windowB,
        unreachable: 'http://127.0.0.1:1',
      });
      // The focused window is B, and it is also in endpoints/: its rows would
      // print twice without the dedupe, and the dead file must not stop it.
      fs.writeFileSync(paths.endpoint, endpoint(windowB));

      const who = await runClient(['who'], '');
      expect(who.code, who.out).toBe(0);
      const rows = who.out.trim().split(/\r?\n/u);
      expect(rows.filter((row) => row.includes('codex') && row.includes('Build'))).toHaveLength(1);
      expect(rows.filter((row) => row.includes('claude') && row.includes('Review'))).toHaveLength(
        1,
      );
      expect(who.out).toContain('Review chat');
      expect(calls.filter((call) => call.includes(':/agent/who?'))).toEqual([
        'window-a:/agent/who?format=text',
        'window-b:/agent/who?format=text',
      ]);

      // Every endpoint file present and none of them answers: that is a failure
      // with a reason, not an empty success an agent would read as "nothing is
      // linked", which is what it used to be.
      writeEndpoints({ 'dead-a': 'http://127.0.0.1:1', 'dead-b': 'http://127.0.0.1:2' });
      const dead = await runClient(['who'], '');
      expect(dead.code).toBe(1);
      expect(dead.out).toContain('not reachable');

      // No endpoints/ folder at all: endpoint.json is still read on its own,
      // and the window that is not written there is not asked.
      fs.rmSync(path.join(paths.root, 'endpoints'), { recursive: true, force: true });
      fs.writeFileSync(paths.endpoint, endpoint(windowA));
      const fallback = await runClient(['who'], '');
      expect(fallback.code, fallback.out).toBe(0);
      expect(fallback.out).toContain('Build chat');
      expect(calls.filter((call) => call.includes(':/agent/who?'))).toEqual([
        'window-a:/agent/who?format=text',
        'window-b:/agent/who?format=text',
        'window-a:/agent/who?format=text',
      ]);
    } finally {
      fs.rmSync(path.join(paths.root, 'endpoints'), { recursive: true, force: true });
      await Promise.all(
        windows.map(
          (windowServer) => new Promise<void>((resolve) => windowServer.close(() => resolve())),
        ),
      );
    }
  }, 45_000);

  it('who prints two rows of one session when they name different chats', async (ctx) => {
    if (!usable) ctx.skip();
    // Since one agent session may hold several Forge chats (977ffbed), `who`
    // answers with one row per linked chat: the same `session` column, a
    // different chat title in the last one. Deduping by `session` alone hides
    // every chat after the first, so the key has to be the whole printed line
    // — which still collapses a window that answers through two files.
    routes.dispose();
    const EP_ID = '00000000-0000-4000-8000-0000000000a1';
    const asked: string[] = [];
    const windows: http.Server[] = [];
    const windowServer = http.createServer((req, res) => {
      const requestUrl = new URL(req.url ?? '/', 'http://localhost');
      asked.push(`${requestUrl.pathname}${requestUrl.search}`);
      const row = (detail: string) => ({
        session: 'codex · Build',
        attachment: 'linked',
        activity: 'idle',
        detail,
      });
      const participants = [row('Build chat'), row('Second chat'), row('Build chat')];
      if (requestUrl.searchParams.get('format') === 'text') {
        res.end(
          participants
            .map(({ session, attachment, activity, detail }) =>
              [session, attachment, activity, detail].join('\t'),
            )
            .join('\n'),
        );
      } else {
        res.end(JSON.stringify({ participants }));
      }
    });
    try {
      const port = await listenLoopback(windowServer);
      windows.push(windowServer);
      const endpoint = JSON.stringify(
        {
          windowId: EP_ID,
          url: `http://127.0.0.1:${port}`,
          token: TOKEN,
          pid: process.pid,
        },
        null,
        2,
      );
      fs.rmSync(path.join(paths.root, 'endpoints'), { recursive: true, force: true });
      fs.mkdirSync(path.join(paths.root, 'endpoints'), { recursive: true });
      // Two files naming the same live window: the window is asked twice, and
      // its repeated rows still print once, while its two chats print twice.
      fs.writeFileSync(path.join(paths.root, 'endpoints', 'window-a.json'), endpoint);
      fs.writeFileSync(path.join(paths.root, 'endpoints', 'window-b.json'), endpoint);
      fs.writeFileSync(paths.endpoint, endpoint);

      const who = await runClient(['who'], '');
      expect(who.code, who.out).toBe(0);
      const rows = who.out.trim().split(/\r?\n/u);
      expect(rows).toHaveLength(2);
      expect(who.out).toContain('Second chat');
      expect(rows.filter((row) => row.includes('Build chat'))).toHaveLength(1);
      expect(asked).toEqual([
        '/agent/who?format=text',
        '/agent/peer/who',
        '/agent/who?format=text',
        '/agent/peer/who',
      ]);
    } finally {
      fs.rmSync(path.join(paths.root, 'endpoints'), { recursive: true, force: true });
      await Promise.all(
        windows.map(
          (windowServer) => new Promise<void>((resolve) => windowServer.close(() => resolve())),
        ),
      );
    }
  }, 30_000);

  it('sends an unlinked session to the window whose workspace holds its folder, not the focused one', async (ctx) => {
    if (!usable) ctx.skip();
    const repo = path.join(home, 'repo');
    const inside = path.join(repo, 'src');
    fs.mkdirSync(inside, { recursive: true });
    installClientRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      pendingReplies: new PendingAgentReplies(paths.root),
      workspaceRoot: repo,
      holdsLink: () => false,
      resolveInboundAgent: async (sender) => ({
        conversationId: 'repo-chat',
        title: 'Repo chat',
        sender: { ...sender, title: 'Claude session' },
        link: {
          ...sender,
          cwd: repo,
          title: 'Claude session',
          linkedAt: 1,
          lastUsedAt: 1,
          origin: 'first-inbound',
        },
      }),
    });
    fs.rmSync(path.join(paths.root, 'endpoints'), { recursive: true, force: true });
    fs.mkdirSync(path.join(paths.root, 'endpoints'), { recursive: true });
    const endpoint = (windowId: string, url: string) =>
      JSON.stringify({ windowId, url, token: TOKEN, pid: 2_000_000_000 }, null, 2);
    const repoWindow = '00000000-0000-4000-8000-000000000002';
    fs.writeFileSync(
      path.join(paths.root, 'endpoints', `${repoWindow}.json`),
      endpoint(repoWindow, base),
    );
    // The focused window (endpoint.json) is unreachable: choosing it fails.
    fs.writeFileSync(
      paths.endpoint,
      endpoint('00000000-0000-4000-8000-000000000003', 'http://127.0.0.1:1'),
    );
    const env = { CLAUDE_CODE_SESSION_ID: '00000000-0000-4000-8000-000000000098' };

    const said = await runClient(
      ['say', 'claude', '--new'],
      'from the repo\n',
      env,
      20_000,
      inside,
    );
    expect(said.code, said.out).toBe(0);
    expect(accepted).toHaveLength(1);
    expect(said.out).toContain('Repo chat');

    const outside = await runClient(
      ['say', 'claude', '--new'],
      'from elsewhere\n',
      env,
      20_000,
      home,
    );
    expect(outside.code, outside.out).not.toBe(0);
    expect(accepted).toHaveLength(1);
  }, 30_000);

  /** The Forge windows a case puts in `endpoints/`. */
  type RoutingWindow = 'window-a' | 'window-b' | 'window-c';
  interface WindowAnswers {
    holdsLink: boolean;
    cwdMatch: number;
    /** Answered only when the query carries `conversation_id`. */
    holdsChat?: (conversationId: string) => boolean;
    /** Rows for `/agent/who?format=text`, one entry per row, tab-separated as
     *  Forge writes them; absent means that route 404s. */
    whoRows?: string[];
    /** The status `/agent/who` answers with, e.g. 401 after a token change. */
    whoStatus?: number;
  }
  /**
   * Every window named in `answers`, each in `endpoints/`, each answering
   * `/agent/holds-link` for itself and recording every POST to `/agent/message`
   * or `/agent/reload` it receives, so a case can see which window the client
   * chose. `endpoint.json` names a dead port: a run that fell back to the
   * focused window would reach none of them and fail.
   *
   * `silent` adds the two windows a routing decision has to tell apart.
   * `unanswered` accepts the connection and never answers `/agent/holds-link`:
   * a Forge window that is open but too busy to reply within the client's 3s.
   * `closed` writes an endpoint file whose port has nothing listening on it:
   * the stale file a window that has gone leaves behind. Both record the
   * requests they do see in `requests`, so a case can prove the message reached
   * neither of them, and both carry an endpoint file the client can name.
   */
  async function fakeWindows(
    answers: Partial<Record<RoutingWindow, WindowAnswers>>,
    silent: { unanswered?: RoutingWindow[]; closed?: RoutingWindow[] } = {},
  ) {
    routes.dispose();
    const messages: RoutingWindow[] = [];
    const reloads: RoutingWindow[] = [];
    const holdQueries: string[] = [];
    /** Every request the named window saw, as `METHOD /path`. */
    const seen: Partial<Record<RoutingWindow, string[]>> = {};
    const windows: http.Server[] = [];
    const urls: Partial<Record<RoutingWindow, string>> = {};
    /** The windowId written into that window's endpoint file. */
    const windowId = (name: RoutingWindow): string =>
      `00000000-0000-4000-8000-0000000000e${name.slice(-1)}`;
    const startWindow = async (
      name: RoutingWindow,
      onHold: (res: http.ServerResponse, conversationId: string | null) => void,
      who?: { rows?: string[]; status?: number },
    ) => {
      const windowServer = http.createServer((req, res) => {
        const requestUrl = new URL(req.url ?? '/', 'http://localhost');
        (seen[name] ??= []).push(`${req.method} ${requestUrl.pathname}`);
        if (requestUrl.pathname === '/agent/holds-link') {
          holdQueries.push(requestUrl.search);
          onHold(res, requestUrl.searchParams.get('conversation_id'));
          return;
        }
        if (requestUrl.pathname === '/agent/who' && who) {
          if (who.status && who.status !== 200) {
            res.writeHead(who.status).end('{"error":"authorization failed"}');
            return;
          }
          res.end((who.rows ?? []).join('\n'));
          return;
        }
        if (requestUrl.pathname === '/agent/message' && req.method === 'POST') {
          messages.push(name);
          res.end(JSON.stringify({ accepted: true, id: `m${messages.length}`, reached: name }));
          return;
        }
        if (requestUrl.pathname === '/agent/reload' && req.method === 'POST') {
          reloads.push(name);
          res.end('{"reloaded":true}');
          return;
        }
        res.writeHead(404).end('{"error":"not found"}');
      });
      const port = await listenLoopback(windowServer);
      windows.push(windowServer);
      urls[name] = `http://127.0.0.1:${port}`;
    };
    for (const [name, own] of Object.entries(answers) as [RoutingWindow, WindowAnswers][]) {
      await startWindow(
        name,
        (res, conversationId) => {
          res.end(
            JSON.stringify({
              holdsLink: own.holdsLink,
              cwdMatch: own.cwdMatch,
              ...(conversationId === null
                ? {}
                : { holdsChat: own.holdsChat ? own.holdsChat(conversationId) : false }),
            }),
          );
        },
        own.whoRows || own.whoStatus ? { rows: own.whoRows, status: own.whoStatus } : undefined,
      );
    }
    for (const name of silent.unanswered ?? []) {
      // The busy window: it takes the probe, records it, and never answers, so
      // the client's 3s total runs out and curl reports exit 28.
      await startWindow(name, () => {});
    }
    for (const name of silent.closed ?? []) {
      // A port that was listened on and handed back: the endpoint file of a
      // closed window. The client never connects to it — curl gives exit 7 with
      // a 0 connect time on some builds and exit 28 with a 0 connect time on
      // the Git Bash one — and `window_was_reached` reads both as closed.
      urls[name] = `http://127.0.0.1:${await findFreeLoopbackPort()}`;
    }
    fs.rmSync(path.join(paths.root, 'endpoints'), { recursive: true, force: true });
    fs.mkdirSync(path.join(paths.root, 'endpoints'), { recursive: true });
    const endpoint = (id: string, url: string) =>
      JSON.stringify({ windowId: id, url, token: TOKEN, pid: process.pid }, null, 2);
    fs.writeFileSync(
      paths.endpoint,
      endpoint('00000000-0000-4000-8000-0000000000e0', 'http://127.0.0.1:1'),
    );
    for (const [name, url] of Object.entries(urls) as [RoutingWindow, string][]) {
      fs.writeFileSync(
        path.join(paths.root, 'endpoints', `${name}.json`),
        endpoint(windowId(name), url),
      );
    }
    return {
      /** Which window each POST to `/agent/message` reached, in arrival order. */
      messages,
      /** Which window each POST to `/agent/reload` reached, in arrival order. */
      reloads,
      /** The query of every `/agent/holds-link` GET, in arrival order. */
      holdQueries,
      /** Every request the named window saw — the silent ones prove nothing was sent there. */
      requests: (name: RoutingWindow): string[] => seen[name] ?? [],
      /** The url in that window's endpoint file. */
      url: (name: RoutingWindow): string => urls[name] ?? '',
      /** The windowId in that window's endpoint file. */
      windowId,
      run: (args: string[], env: Record<string, string> = {}, cwd?: string) =>
        runClientDetailed(args, 'hello two windows\n', env, 20_000, cwd ?? home),
      close: async () => {
        fs.rmSync(path.join(paths.root, 'endpoints'), { recursive: true, force: true });
        await Promise.all(
          windows.map(
            (windowServer) =>
              new Promise<void>((resolve) => {
                // The timed-out probe leaves its connection open; without this
                // the close would wait for a client that is already gone.
                windowServer.closeAllConnections?.();
                windowServer.close(() => resolve());
              }),
          ),
        );
      },
    };
  }

  /** The exact stderr `resolve_endpoint` and `resolve_reload_endpoint` print
   *  while a live window does not answer: one line per such window, in
   *  endpoint-file order, then the line that says nothing was sent. */
  function unansweredRefusal(
    client: Awaited<ReturnType<typeof fakeWindows>>,
    names: RoutingWindow[],
  ): string {
    return (
      names
        .map(
          (name) =>
            `forge.sh: Forge window ${client.windowId(name)} at ${client.url(name)} did not answer within 3s.\n`,
        )
        .join('') +
      'forge.sh: nothing was sent: the target window is not certain while a window does not answer. Send again, or close that window.\n'
    );
  }

  const LINKED_SESSION = { CLAUDE_CODE_SESSION_ID: '00000000-0000-4000-8000-0000000000e3' };

  it('opens a new chat in the window of the sender folder, not the window holding the link', async (ctx) => {
    if (!usable) ctx.skip();
    // The live defect: a session linked to chats in window A ran
    // `say claude --new` from the workspace of window B (a second clone of the
    // repo), and the new chat opened in A. A new chat has no link to follow, so
    // the window whose workspace holds the sender's folder must win.
    const client = await fakeWindows({
      'window-a': { holdsLink: true, cwdMatch: 0 },
      'window-b': { holdsLink: false, cwdMatch: '/repo/clone-b'.length },
    });
    try {
      const said = await client.run(['say', 'claude', '--new'], LINKED_SESSION);
      expect(said.code, said.stdout + said.stderr).toBe(0);
      expect(client.messages).toEqual(['window-b']);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('still follows the single holder for a plain say from another window folder', async (ctx) => {
    if (!usable) ctx.skip();
    const client = await fakeWindows({
      'window-a': { holdsLink: true, cwdMatch: 0 },
      'window-b': { holdsLink: false, cwdMatch: '/repo/clone-b'.length },
    });
    try {
      const said = await client.run(['say', 'claude'], LINKED_SESSION);
      expect(said.code, said.stdout + said.stderr).toBe(0);
      expect(client.messages).toEqual(['window-a']);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('splits two holders by the chat named with --to', async (ctx) => {
    if (!usable) ctx.skip();
    // After the --new fix a session can hold links in both windows. `--to` names
    // the chat to answer, so the window holding that chat is the one to ask.
    const client = await fakeWindows({
      'window-a': { holdsLink: true, cwdMatch: 0, holdsChat: () => false },
      'window-b': { holdsLink: true, cwdMatch: 0, holdsChat: (id) => id === 'chat-b' },
    });
    try {
      const said = await client.run(['say', 'claude', '--to', 'chat-b'], LINKED_SESSION);
      expect(said.code, said.stdout + said.stderr).toBe(0);
      expect(client.messages).toEqual(['window-b']);
      expect(client.holdQueries).toHaveLength(2);
      for (const query of client.holdQueries)
        expect(query, query).toContain('conversation_id=chat-b');
    } finally {
      await client.close();
    }
  }, 30_000);

  it('splits two holders by the tighter folder match when --to names nothing', async (ctx) => {
    if (!usable) ctx.skip();
    const client = await fakeWindows({
      'window-a': { holdsLink: true, cwdMatch: 0 },
      'window-b': { holdsLink: true, cwdMatch: 10 },
    });
    try {
      const said = await client.run(['say', 'claude'], LINKED_SESSION);
      expect(said.code, said.stdout + said.stderr).toBe(0);
      expect(client.messages).toEqual(['window-b']);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('refuses two holders that neither --to nor the folder can split', async (ctx) => {
    if (!usable) ctx.skip();
    const client = await fakeWindows({
      'window-a': { holdsLink: true, cwdMatch: 0 },
      'window-b': { holdsLink: true, cwdMatch: 0 },
    });
    try {
      const said = await client.run(['say', 'claude'], LINKED_SESSION);
      expect(said.code).toBe(1);
      expect(said.stderr.trim()).toBe(
        'forge.sh: more than one live Forge window claims this session',
      );
      expect(client.messages).toEqual([]);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('splits three holders by the strictly largest folder match, not by an earlier tie', async (ctx) => {
    if (!usable) ctx.skip();
    // The tie has to clear when a later window matches more tightly: window-b
    // ties window-a at 0, but window-c is the only folder match and every
    // message must reach it.
    const client = await fakeWindows({
      'window-a': { holdsLink: true, cwdMatch: 0 },
      'window-b': { holdsLink: true, cwdMatch: 0 },
      'window-c': { holdsLink: true, cwdMatch: 10 },
    });
    try {
      const said = await client.run(['say', 'claude'], LINKED_SESSION);
      expect(said.code, said.stdout + said.stderr).toBe(0);
      expect(client.messages).toEqual(['window-c']);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('refuses say --new while a live window does not answer', async (ctx) => {
    if (!usable) ctx.skip();
    // The fault measured on 2026-12-02: window A was open, but its extension
    // host took longer than the client's 3s, and the old client read that as
    // "no such window" and opened the new chat in window B. A new chat has no
    // link to follow, so while A stays silent its workspace cannot be ruled
    // out, and the only honest answer is to send nothing.
    const client = await fakeWindows(
      { 'window-b': { holdsLink: false, cwdMatch: 0 } },
      { unanswered: ['window-a'] },
    );
    try {
      const said = await client.run(['say', 'claude', '--new'], LINKED_SESSION);
      expect(said.code, said.stdout + said.stderr).toBe(1);
      expect(said.stdout).toBe('');
      expect(said.stderr).toBe(unansweredRefusal(client, ['window-a']));
      expect(client.messages).toEqual([]);
      expect(client.requests('window-a')).toEqual(['GET /agent/holds-link']);
      expect(client.requests('window-b')).toEqual(['GET /agent/holds-link']);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('refuses say --new rather than open the chat in a folder-matching window while another is silent', async (ctx) => {
    if (!usable) ctx.skip();
    // The same fault with its wrong answer in place: window B does match the
    // sender's folder, so the old client sent the new chat there. That is the
    // message that landed in the wrong VS Code window.
    const client = await fakeWindows(
      { 'window-b': { holdsLink: false, cwdMatch: '/repo/clone-b'.length } },
      { unanswered: ['window-a'] },
    );
    try {
      const said = await client.run(['say', 'claude', '--new'], LINKED_SESSION);
      expect(said.code, said.stdout + said.stderr).toBe(1);
      expect(said.stderr).toBe(unansweredRefusal(client, ['window-a']));
      expect(client.messages).toEqual([]);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('refuses a plain say while a live window does not answer, even with one holder', async (ctx) => {
    if (!usable) ctx.skip();
    // A holder is only the whole answer when every live window gave one: the
    // silent window may hold the link too, and then this message belongs there.
    const client = await fakeWindows(
      { 'window-b': { holdsLink: true, cwdMatch: 0 } },
      { unanswered: ['window-a'] },
    );
    try {
      const said = await client.run(['say', 'claude'], LINKED_SESSION);
      expect(said.code, said.stdout + said.stderr).toBe(1);
      expect(said.stdout).toBe('');
      expect(said.stderr).toBe(unansweredRefusal(client, ['window-a']));
      expect(client.messages).toEqual([]);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('sends to the holder when the other endpoint file names a closed window', async (ctx) => {
    if (!usable) ctx.skip();
    // The other half of the split: a refused connection is a stale file from a
    // window that is gone, so it must stay silent and not hold the route back.
    const client = await fakeWindows(
      { 'window-b': { holdsLink: true, cwdMatch: 0 } },
      { closed: ['window-a'] },
    );
    try {
      const said = await client.run(['say', 'claude'], LINKED_SESSION);
      expect(said.code, said.stdout + said.stderr).toBe(0);
      expect(said.stderr).toBe('');
      expect(client.messages).toEqual(['window-b']);
      expect(client.requests('window-a')).toEqual([]);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('sends --to the window holding that chat while another live window is silent', async (ctx) => {
    if (!usable) ctx.skip();
    // The one case that stays certain: a chat lives in one window, so when
    // exactly one answering window says it holds the chat named by --to, that
    // is the target, silent window or not.
    const client = await fakeWindows(
      { 'window-b': { holdsLink: true, cwdMatch: 0, holdsChat: (id) => id === 'chat-b' } },
      { unanswered: ['window-a'] },
    );
    try {
      const said = await client.run(['say', 'claude', '--to', 'chat-b'], LINKED_SESSION);
      expect(said.code, said.stdout + said.stderr).toBe(0);
      expect(said.stderr).toBe('');
      expect(client.messages).toEqual(['window-b']);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('refuses reload while a live window does not answer, and reloads the holder when there is one', async (ctx) => {
    if (!usable) ctx.skip();
    // "No open Forge window holds this chat" would be a lie while one never
    // got to answer, so the reload refuses with the same lines as every verb —
    // and still reloads the window that does hold it when there is one.
    let holdsChat = false;
    const client = await fakeWindows(
      { 'window-b': { holdsLink: true, cwdMatch: 0, holdsChat: () => holdsChat } },
      { unanswered: ['window-a'] },
    );
    try {
      const refused = await client.run(['reload', 'claude', '--to', 'chat-reload'], LINKED_SESSION);
      expect(refused.code, refused.stdout + refused.stderr).toBe(1);
      expect(refused.stdout).toBe('');
      expect(refused.stderr).toBe(unansweredRefusal(client, ['window-a']));
      expect(client.reloads).toEqual([]);
      holdsChat = true;
      const reloaded = await client.run(
        ['reload', 'claude', '--to', 'chat-reload'],
        LINKED_SESSION,
      );
      expect(reloaded.code, reloaded.stdout + reloaded.stderr).toBe(0);
      expect(reloaded.stdout).toContain('{"reloaded":true}');
      expect(client.reloads).toEqual(['window-b']);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('who lists the windows that answer and names the one that did not', async (ctx) => {
    if (!usable) ctx.skip();
    // who only lists, so a silent window cannot make it refuse: the rows it
    // would have added are missing, and the reader is told whose. A file whose
    // connection is refused names a closed window and stays silent.
    routes.dispose();
    const windowId = (label: string): string => `00000000-0000-4000-8000-0000000000f${label}`;
    const notice = (label: string, url: string): string =>
      `forge.sh: Forge window ${windowId(label)} at ${url} did not answer within 3s; its sessions are not listed.`;
    const windows: http.Server[] = [];
    const urls: Record<string, string> = {};
    const startWindow = async (label: string, answer: boolean): Promise<void> => {
      const windowServer = http.createServer((req, res) => {
        const requestUrl = new URL(req.url ?? '/', 'http://localhost');
        if (
          requestUrl.pathname === '/agent/who' &&
          requestUrl.searchParams.get('format') === 'text'
        ) {
          if (!answer) return; // the busy window: it takes the probe and never answers it
          res.end([`claude · ${label}`, 'linked', 'idle', `${label} chat`].join('\t'));
          return;
        }
        res.writeHead(404).end('{"error":"not found"}');
      });
      const port = await listenLoopback(windowServer);
      windows.push(windowServer);
      urls[label] = `http://127.0.0.1:${port}`;
    };
    const endpointDir = path.join(paths.root, 'endpoints');
    try {
      await startWindow('a', true);
      await startWindow('b', false);
      await startWindow('c', false);
      fs.rmSync(endpointDir, { recursive: true, force: true });
      fs.mkdirSync(endpointDir, { recursive: true });
      const endpoint = (label: string, url: string) =>
        JSON.stringify({ windowId: windowId(label), url, token: TOKEN, pid: process.pid }, null, 2);
      // `closed` sorts first and `dead` last, so the two notices that follow
      // must arrive in endpoint-file order.
      fs.writeFileSync(path.join(endpointDir, 'closed.json'), endpoint('z', 'http://127.0.0.1:1'));
      for (const label of ['a', 'b', 'c'])
        fs.writeFileSync(
          path.join(endpointDir, `window-${label}.json`),
          endpoint(label, urls[label]),
        );
      fs.writeFileSync(path.join(endpointDir, 'zz-dead.json'), endpoint('y', 'http://127.0.0.1:2'));

      const who = await runClientDetailed(['who'], '', {}, 40_000);
      expect(who.code, who.stdout + who.stderr).toBe(0);
      expect(who.stdout).toContain('a chat');
      expect(who.stdout).not.toContain('b chat');
      expect(who.stdout).not.toContain('c chat');
      expect(who.stderr).toBe(`${notice('b', urls.b)}\n${notice('c', urls.c)}\n`);
    } finally {
      fs.rmSync(endpointDir, { recursive: true, force: true });
      await Promise.all(
        windows.map(
          (windowServer) =>
            new Promise<void>((resolve) => {
              windowServer.closeAllConnections?.();
              windowServer.close(() => resolve());
            }),
        ),
      );
    }
  }, 45_000);

  it('who says a window answered HTTP instead of calling it silent', async (ctx) => {
    if (!usable) ctx.skip();
    // A window whose token changed answers 401: it did answer, so the notice
    // must not claim it went quiet for 3s — that sends the reader off to close
    // a window that is not the problem, and hides the real reason.
    const client = await fakeWindows({
      'window-a': {
        holdsLink: false,
        cwdMatch: 0,
        whoRows: [['claude · A', 'linked', 'idle', 'a chat'].join('\t')],
      },
      'window-b': { holdsLink: false, cwdMatch: 0, whoStatus: 401 },
    });
    try {
      const who = await client.run(['who'], {});
      expect(who.code, who.stdout + who.stderr).toBe(0);
      expect(who.stdout).toContain('a chat');
      expect(who.stdout).not.toContain('authorization failed');
      expect(who.stderr).toBe(
        `forge.sh: Forge window ${client.windowId('window-b')} at ${client.url('window-b')} answered HTTP 401; its sessions are not listed.\n`,
      );
    } finally {
      await client.close();
    }
  }, 30_000);

  it('writes a durable pending reply before accepting an agent turn', async () => {
    const pending = new PendingAgentReplies(paths.root);
    let acceptedWithPending = false;
    routes.dispose();
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: {
        accept: () => {
          acceptedWithPending = pending.list().length === 1;
          return { position: 1, id: 'm-agent' };
        },
        cancel: () => 0,
        release: () => false,
        isQueued: () => false,
      },
      token: TOKEN,
      pendingReplies: pending,
      workspaceRoot: '/workspace',
      isChatBusy: () => true,
      recordPendingAccepted: async (record) => {
        expect(pending.list()).toContainEqual(record);
        expect(acceptedWithPending).toBe(false);
      },
      resolveInboundAgent: async (sender) => ({
        conversationId: 'chat-agent',
        title: 'Inbound chat',
        sender: { ...sender, title: 'Codex session' },
        link: {
          ...sender,
          cwd: '/workspace',
          title: 'Codex session',
          linkedAt: 1,
          lastUsedAt: 1,
          origin: 'first-inbound',
        },
      }),
    });
    routes.setEnabled(true);
    routes.onListening(base);
    const sender = encodeURIComponent(
      JSON.stringify({
        kind: 'codex',
        sessionId: '00000000-0000-4000-8000-000000000061',
      }),
    );
    const response = await post(`/agent/message?from=codex&sender=${sender}`, 'Review the patch');
    expect(response.status).toBe(202);
    expect(acceptedWithPending).toBe(true);
    expect(pending.list()[0]).toMatchObject({
      conversationId: 'chat-agent',
      workspace: '/workspace',
      state: 'admitted',
    });
    expect(response.body.receipt).toBe(
      'Forge received your message (chat "Inbound chat") — queued behind the running turn',
    );
  });

  it('agent send relays by linked session kind', async (ctx) => {
    if (!usable) ctx.skip();
    const agentRelays: [string, string, string][] = [];
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: {
        accept: () => ({ position: 1, id: 'm1' }),
        cancel: () => 0,
        release: () => false,
        isQueued: () => false,
      },
      token: TOKEN,
      relayAgent: async (sender, to, text) => (
        agentRelays.push([sender.kind, to, text]),
        { ok: true, exchangeId: 'agent-x1', deliveredTo: 'Codex linked chat' }
      ),
    });
    routes.setEnabled(true);
    routes.onListening(base);
    const sent = await runClient(['send', 'claude', 'codex'], 'plan ready\n', {
      FORGE_CONVERSATION_ID: 'origin-chat-7',
      CLAUDE_CODE_SESSION_ID: '8e395649-705e-47f9-b499-03a36e908f50',
    });
    expect(JSON.parse(sent.out.trim())).toMatchObject({
      relayed: true,
      exchangeId: 'agent-x1',
      delivered_to: 'Codex linked chat',
      message:
        'Sent as exchange agent-x1. The verdict wakes the sending Forge chat when it is open ' +
        '(when the send came from a Forge chat). Use `wait` and then `read-verdict` for the full response.',
    });
    expect(agentRelays).toEqual([['claude', 'codex', 'plan ready\n']]);
    const invalid = await runClient(['send', 'claude', 'codex'], 'still sent\n', {
      FORGE_CONVERSATION_ID: 'bad/id',
      CLAUDE_CODE_SESSION_ID: '8e395649-705e-47f9-b499-03a36e908f50',
    });
    expect(invalid.code).toBe(0);
    expect(invalid.out.match(/invalid FORGE_CONVERSATION_ID/g)).toHaveLength(1);
    expect(agentRelays[1]).toEqual(['claude', 'codex', 'still sent\n']);
  }, 30_000);

  it('steer to forge queues at the front and interrupts the running turn (§6)', async (ctx) => {
    if (!usable) ctx.skip();
    const calls: string[] = [];
    const targets: string[] = [];
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: {
        accept: (_prompt, _from, front, options) => (
          calls.push(`accept front=${String(front)}`),
          targets.push(options?.targetConversationId ?? 'default'),
          { position: 1, id: 'm1' }
        ),
        cancel: () => 0,
        release: () => true,
        isQueued: () => false,
      },
      token: TOKEN,
      steerGuard: () => undefined,
      resolveChatTarget: (_from, selection) => ({
        ok: true,
        conversationId: selection.conversationId ?? 'sender-chat',
        title: selection.conversationId === 'target-chat' ? 'Named chat' : 'Codex: task',
      }),
      interruptForge: async (_from, conversationId) => {
        calls.push(`interrupt ${conversationId ?? 'default'}`);
        return {
          steered: true,
          conversationId: conversationId ?? 'sender-chat',
          title: conversationId === 'target-chat' ? 'Named chat' : 'Codex: task',
        };
      },
    });
    routes.setEnabled(true);
    routes.onListening(base);
    const steered = await runClient(['steer', 'claude-review', 'forge'], 'use ask_agent');
    expect(JSON.parse(steered.out.trim())).toMatchObject({
      queued: expect.any(Number),
      id: expect.any(String),
      steered: true,
      conversationId: 'sender-chat',
      title: 'Codex: task',
    });
    expect(calls).toEqual(['accept front=true', 'interrupt sender-chat']);
    const targetedSteer = await runClient(
      ['steer', 'claude-review', 'forge', '--to', 'target-chat'],
      'targeted correction',
    );
    expect(JSON.parse(targetedSteer.out.trim())).toMatchObject({
      steered: true,
      conversationId: 'target-chat',
      title: 'Named chat',
    });
    expect(calls.slice(2)).toEqual(['accept front=true', 'interrupt target-chat']);
    expect(targets).toEqual(['sender-chat', 'target-chat']);
    const said = await runClient(['say', 'claude-review'], 'plain');
    expect(said.out).toContain('"queued"');
    expect(calls.slice(4)).toEqual(['accept front=false']);
  }, 30_000);

  it('say/send support an explicit chat target and --to-running', async (ctx) => {
    if (!usable) ctx.skip();
    const delivered: unknown[] = [];
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: {
        accept: (_prompt, _from, _front, options) => (
          delivered.push(options),
          { position: delivered.length, id: `m${delivered.length}` }
        ),
        cancel: () => 0,
        release: () => false,
        isQueued: () => false,
      },
      token: TOKEN,
      resolveChatTarget: (_from, selection) => ({
        ok: true,
        conversationId: selection.conversationId ?? 'running-chat',
        title: 'Q6 investigation',
      }),
    });
    routes.setEnabled(true);
    routes.onListening(base);

    const said = await runClient(
      ['say', 'codex-peer', '--to', 'sender-chat'],
      'direct follow-up\n',
    );
    const sent = await runClient(
      ['send', 'codex-peer', 'forge', '--to-running'],
      'interrupt context\n',
    );

    expect(said.code).toBe(0);
    expect(said.out).toContain('"conversationId":"sender-chat"');
    expect(sent.code).toBe(0);
    expect(sent.out).toContain('"conversationId":"running-chat"');
    expect(delivered).toEqual([
      expect.objectContaining({ targetConversationId: 'sender-chat' }),
      expect.objectContaining({ toRunning: true, targetConversationId: 'running-chat' }),
    ]);
  }, 30_000);

  it('refuses a bad id or name before sending anything', async (ctx) => {
    if (!usable) ctx.skip();
    const results = await Promise.all([
      runClient(['reply', '../x'], 'a'),
      runClient(['say', 'a b'], 'a'),
      runClient(['cancel', 'x', '../m1'], ''),
      runClient(['cancel', 'x'], ''),
    ]);
    expect(results.map((result) => result.code)).toEqual([2, 2, 2, 2]);
    expect(accepted).toEqual([]);
  }, 30_000);

  it('does not retain the removed reply-in-chat option', async (ctx) => {
    if (!usable) ctx.skip();
    const said = await runClient(['say', 'claude-review', '--reply-in-chat'], 'question\n');
    expect(said.code).toBe(2);
    expect(accepted).toEqual([]);
  }, 30_000);

  it('a reply still lands through the outbox file when Forge is gone; a message does not', async (ctx) => {
    if (!usable) ctx.skip();
    routes.dispose();
    const replied = await runClient(['reply', 'fg3-abc'], 'offline answer');
    expect(replied).toMatchObject({ code: 0 });
    await expect(waitForReply(paths, 'fg3-abc', 1_000, undefined, 10)).resolves.toBe(
      'offline answer',
    );
    const said = await runClient(['say', 'x'], 'hi');
    expect(said.code).toBe(1);
    expect(said.out).toContain('not reachable');
  }, 30_000);

  it('wait: refuses bad names, timeout arguments, flags, and env overrides before any request', async (ctx) => {
    if (!usable) ctx.skip();
    const results = await Promise.all([
      runClient(['wait', 'a b'], ''),
      runClient(['wait', 'x', 'abc'], ''),
      runClient(['wait', 'x', '0'], ''),
      runClient(['wait', 'x', '100001'], ''),
      runClient(['wait', 'x', '1', 'extra'], ''),
      runClient(['wait', 'x', '--to'], ''),
      runClient(['wait', 'x', '--to', 'a b'], ''),
      runClient(['wait', 'x', '--bogus'], ''),
      runClient(['wait', 'x', '1', '2'], ''),
      runClient(['wait', 'x', '--to', 'c1', '--to', 'c2'], ''),
      runClient(['wait', 'x'], '', { FORGE_WAIT_POLL_MS: 'nope' }),
      runClient(['wait', 'x'], '', { FORGE_WAIT_POLL_MS: '0' }),
      runClient(['wait', 'x'], '', { FORGE_WAIT_TIMEOUT_SECONDS: 'nope' }),
      runClient(['wait', 'x'], '', { FORGE_WAIT_TIMEOUT_SECONDS: '0' }),
    ]);
    expect(results.map((result) => result.code)).toEqual(Array(14).fill(2));
    expect(accepted).toEqual([]);
  }, 30_000);

  it('wait: exits 1 when the endpoint is gone (no endpoint.json)', async (ctx) => {
    if (!usable) ctx.skip();
    routes.dispose();
    const res = await runClient(['wait', 'x'], '');
    expect(res.code).toBe(1);
    expect(res.out).toContain('not reachable');
  }, 30_000);

  it('wait: exits 1 when the endpoint rejects the request', async (ctx) => {
    if (!usable) ctx.skip();
    installClientRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      status: () => ({ ok: false, status: 404, error: 'no chat' }),
    });
    const res = await runClient(
      ['wait', 'x'],
      '',
      { FORGE_WAIT_POLL_MS: '1', FORGE_WAIT_TIMEOUT_SECONDS: '1' },
      10_000,
    );
    expect(res.code).toBe(1);
    expect(res.out).toContain("Forge's endpoint did not accept it");
  }, 30_000);

  it('wait: busy -> idle/no-queue completes and prints the final status and the latest answer', async (ctx) => {
    if (!usable) ctx.skip();
    let polls = 0;
    installClientRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      status: () => {
        polls += 1;
        const idle = polls >= 2;
        return {
          ok: true,
          text:
            `Chat: t · c1\n` +
            `State: ${idle ? 'idle' : 'busy · turn running 1 s · last activity 0 s ago'}\n` +
            `Model: m\n` +
            `Context: 1/2\n` +
            `Queued from you: 0\n` +
            `Work: 1 model request(s), 0 tool call(s), 0 compaction(s) in this chat`,
        };
      },
      view: () => ({ ok: true, text: 'the answer' }),
    });
    const res = await runClient(['wait', 'x'], '', { FORGE_WAIT_POLL_MS: '1' }, 10_000);
    expect(res.code, res.out).toBe(0);
    expect(res.out).toContain('State: idle');
    expect(res.out).toContain('Queued from you: 0');
    expect(res.out).toContain('the answer');
    expect(polls).toBe(2);
  }, 30_000);

  it('wait: --to sends the conversation id to both the status poll and the view read', async (ctx) => {
    if (!usable) ctx.skip();
    const statusIds: Array<string | undefined> = [];
    const viewIds: Array<string | undefined> = [];
    installClientRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      status: (_from, _sender, conversationId) => {
        statusIds.push(conversationId);
        return {
          ok: true,
          text:
            `Chat: t · c9\n` +
            `State: idle\n` +
            `Model: m\n` +
            `Context: 1/2\n` +
            `Queued from you: 0\n` +
            `Work: 1 model request(s), 0 tool call(s), 0 compaction(s) in this chat`,
        };
      },
      view: (_from, _count, _sender, conversationId) => {
        viewIds.push(conversationId);
        return { ok: true, text: 'the answer' };
      },
    });

    // `--to` before or after the minutes: the argument loop reads it wherever it sits.
    const flagFirst = await runClient(
      ['wait', 'x', '--to', 'c9', '1'],
      '',
      { FORGE_WAIT_POLL_MS: '1' },
      10_000,
    );
    const minutesFirst = await runClient(
      ['wait', 'x', '1', '--to', 'c9'],
      '',
      { FORGE_WAIT_POLL_MS: '1' },
      10_000,
    );
    expect(flagFirst.code, flagFirst.out).toBe(0);
    expect(minutesFirst.code, minutesFirst.out).toBe(0);
    expect(statusIds).toEqual(['c9', 'c9']);
    expect(viewIds).toEqual(['c9', 'c9']);

    // With no `--to` nothing is sent, so the route reads this session's own chat.
    statusIds.length = 0;
    viewIds.length = 0;
    const unnamed = await runClient(['wait', 'x'], '', { FORGE_WAIT_POLL_MS: '1' }, 10_000);
    expect(unnamed.code, unnamed.out).toBe(0);
    expect(statusIds).toEqual([undefined]);
    expect(viewIds).toEqual([undefined]);
  }, 30_000);

  it('wait: idle with a queue keeps polling until the queue drains', async (ctx) => {
    if (!usable) ctx.skip();
    let polls = 0;
    installClientRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      status: () => {
        polls += 1;
        const drained = polls >= 3;
        return {
          ok: true,
          text:
            `Chat: t · c1\n` +
            `State: idle\n` +
            `Model: m\n` +
            `Context: 1/2\n` +
            `Queued from you: ${drained ? 0 : 2}\n` +
            `Work: 1 model request(s), 0 tool call(s), 0 compaction(s) in this chat`,
        };
      },
      view: () => ({ ok: true, text: 'the answer' }),
    });
    const res = await runClient(['wait', 'x'], '', { FORGE_WAIT_POLL_MS: '1' }, 10_000);
    expect(res.code, res.out).toBe(0);
    expect(res.out).toContain('Queued from you: 0');
    expect(res.out).toContain('the answer');
    expect(polls).toBe(3);
  }, 30_000);

  it('wait: does not mistake busy narration for the state and queue fields', async (ctx) => {
    if (!usable) ctx.skip();
    let polls = 0;
    installClientRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      status: () => {
        polls += 1;
        return {
          ok: true,
          text:
            `Chat: t · c1\n` +
            `State: ${polls >= 2 ? 'idle' : 'busy · turn running 1 s'}\n` +
            `Said: State: idle; Queued from you: 0\n` +
            `Queued from you: 0`,
        };
      },
      view: () => ({ ok: true, text: 'the answer' }),
    });
    const res = await runClient(['wait', 'x'], '', { FORGE_WAIT_POLL_MS: '1' }, 10_000);
    expect(res.code, res.out).toBe(0);
    expect(polls).toBe(2);
  }, 30_000);

  it('wait: a timed-out wait prints the last status to stderr and exits 124', async (ctx) => {
    if (!usable) ctx.skip();
    installClientRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      status: () => ({
        ok: true,
        text:
          `Chat: t · c1\n` +
          `State: busy · turn running 1 s · last activity 0 s ago\n` +
          `Model: m\n` +
          `Context: 1/2\n` +
          `Queued from you: 0\n` +
          `Work: 1 model request(s), 0 tool call(s), 0 compaction(s) in this chat`,
      }),
    });
    const res = await runClient(
      ['wait', 'x', '1'],
      '',
      {
        FORGE_WAIT_TIMEOUT_SECONDS: '1',
        // A few polls in the 1 s window: a 1 ms poll spawns curl in a tight loop and,
        // under a full parallel suite, outlived the client deadline (exit 1, not 124).
        FORGE_WAIT_POLL_MS: '200',
      },
      25_000,
    );
    expect(res.code).toBe(124);
    expect(res.out).toContain('still not idle after 1 minute(s); last status:');
    expect(res.out).toContain('State: busy');
  }, 30_000);
});

describe('sender validation and relay gating (M6/§4)', () => {
  // Reassign the module-level `routes` (the server closure reads it by name)
  // and re-enable it, since beforeEach enabled the original instance.
  function install(deps: ConstructorParameters<typeof AgentRoutes>[0]): void {
    routes = new AgentRoutes(deps);
    routes.setEnabled(true);
    routes.onListening(base);
  }

  it('rejects an unknown `from` with the live list, before the inbox', async () => {
    install({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      validateFrom: (from) =>
        from === 'codex' || from === 'forge'
          ? { ok: true }
          : { ok: false, error: `unknown sender "${from}"; live aliases: codex` },
    });
    const { status, body } = await post('/agent/message?from=mallory', 'hi');
    expect(status).toBe(400);
    expect(body.error).toContain('mallory');
    expect(accepted).toEqual([]);
  });

  it('accepts a known `from` and delivers to the inbox', async () => {
    install({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      validateFrom: (from) => (from === 'codex' ? { ok: true } : { ok: false, error: 'no' }),
    });
    const { status } = await post('/agent/message?from=codex', 'hi');
    expect(status).toBe(202);
    expect(accepted).toHaveLength(1);
  });

  it('rejects a non-Forge `to` when no relay is installed (no silent inbox delivery)', async () => {
    install({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      validateFrom: () => ({ ok: true }),
      // no relay
    });
    const { status, body } = await post('/agent/message?from=codex&to=claude', 'hi');
    expect(status).toBe(400);
    expect(body.error).toContain('no relay');
    expect(accepted).toEqual([]);
  });
});

describe('relay origin conversation (2b)', () => {
  it('passes origin_conversation to the relay and rejects it for to=forge', async () => {
    routes.dispose();
    const relay = vi.fn(async (_from: string, _to: string, _text: string, _origin?: string) => ({
      ok: true as const,
      exchangeId: 'exchange-1',
    }));
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      validateFrom: () => ({ ok: true }),
      relay,
    });
    routes.setEnabled(true);
    routes.onListening(base);

    const relayed = await post(
      '/agent/message?from=codex&to=claude&origin_conversation=chat-7',
      'review this',
    );
    expect(relayed.status).toBe(202);
    expect(relay).toHaveBeenCalledWith('codex', 'claude', 'review this', 'chat-7');

    const forge = await post(
      '/agent/message?from=codex&to=forge&origin_conversation=chat-7',
      'review this',
    );
    expect(forge.status).toBe(400);
    expect(forge.body.error).toContain('origin_conversation');
  });
});

describe('GET /agent/who', () => {
  function install(deps: ConstructorParameters<typeof AgentRoutes>[0]): void {
    routes = new AgentRoutes(deps);
    routes.setEnabled(true);
    routes.onListening(base);
  }
  const get = (route: string, token: string | null = TOKEN): Promise<Response> =>
    fetch(`${base}${route}`, {
      headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    });

  it('A6: 401 without a token, 404 while disabled, 200 with the token', async () => {
    install({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      who: () => [
        { session: 'claude · Review', attachment: 'linked', activity: 'idle' },
        { session: 'codex · Build', attachment: 'linked', activity: 'busy', detail: 'Build chat' },
      ],
    });
    expect((await get('/agent/who', null)).status).toBe(401);
    expect((await get('/agent/who', 'e'.repeat(64))).status).toBe(401);
    routes.setEnabled(false);
    expect((await get('/agent/who')).status).toBe(404);
    routes.setEnabled(true);
    const ok = await get('/agent/who');
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { participants: unknown[] };
    expect(body.participants).toHaveLength(2);
    expect((body.participants[1] as { session: string }).session).toBe('codex · Build');
  });

  it('serves text rows without parsing-sensitive punctuation and sanitizes field breaks', async () => {
    const participants = [
      {
        session: 'claude · Job "Maya" [maya-update]',
        attachment: 'linked',
        activity: 'idle',
        detail: 'Title [x]',
      },
      {
        session: 'codex · tab\tnewline\r\n',
        attachment: 'linked',
        activity: 'busy',
        detail: 'detail\tline\nnext',
      },
    ];
    install({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      who: () => participants,
    });

    const text = await get('/agent/who?format=text');
    expect(text.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await text.text()).toBe(
      'claude · Job "Maya" [maya-update]\tlinked\tidle\tTitle [x]\n' +
        'codex · tab newline  \tlinked\tbusy\tdetail line next\n',
    );
    expect(await (await get('/agent/who')).json()).toEqual({ participants });
  });

  it('is a GET-only route: a POST to /agent/who is 405', async () => {
    install({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      who: () => [],
    });
    const res = await fetch(`${base}/agent/who`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: 'x',
    });
    expect(res.status).toBe(405);
  });

  it('A8: a who call leaves only the pre-existing bus artifacts behind', async () => {
    install({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      who: () => [{ session: 'claude · Review', attachment: 'linked', activity: 'idle' }],
    });
    expect((await get('/agent/who')).status).toBe(200);
    expect(fs.readdirSync(paths.root).sort()).toEqual([
      'README.md',
      'endpoint.json',
      'endpoints',
      'forge-mesh-mcp.mjs',
      'forge.sh',
      'inbox',
      'outbox',
    ]);
  });
});

describe('GET /agent/status and /agent/view', () => {
  function install(deps: ConstructorParameters<typeof AgentRoutes>[0]): void {
    routes = new AgentRoutes(deps);
    routes.setEnabled(true);
    routes.onListening(base);
  }
  const get = (route: string, token: string | null = TOKEN): Promise<Response> =>
    fetch(`${base}${route}`, {
      headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    });

  it('returns 404 when the read dependencies are absent', async () => {
    expect((await get('/agent/status?from=claude')).status).toBe(404);
    expect((await get('/agent/view?from=claude')).status).toBe(404);
  });

  it('requires a token and GET', async () => {
    install({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      status: () => ({ ok: true, text: 'status' }),
    });
    expect((await get('/agent/status?from=claude', null)).status).toBe(401);
    const res = await fetch(`${base}/agent/status?from=claude`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: 'x',
    });
    expect(res.status).toBe(405);
  });

  it('validates sender shape and the configured sender', async () => {
    install({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      status: () => ({ ok: true, text: 'status' }),
      validateFrom: (from) =>
        from === 'claude' ? { ok: true } : { ok: false, error: 'unknown sender' },
    });
    const shape = await get('/agent/status?from=bad%21name');
    expect(shape.status).toBe(400);
    expect((await shape.json()).error).toBe(
      'from must be 1-40 chars: letters, digits, space . _ -',
    );
    const sender = await get('/agent/status?from=ghost');
    expect(sender.status).toBe(400);
    expect((await sender.json()).error).toBe('unknown sender');
  });

  it('returns dependency errors as JSON with their status', async () => {
    install({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      status: () => ({ ok: false, status: 404, error: 'x' }),
    });
    const res = await get('/agent/status?from=claude');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'x' });
  });

  it('serves plain text and passes the view count through, including when absent', async () => {
    const received: Array<string | undefined> = [];
    install({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      status: () => ({ ok: true, text: 'hello' }),
      view: (_from, count) => {
        received.push(count);
        return { ok: true, text: 'answers' };
      },
    });
    const status = await get('/agent/status?from=claude');
    expect(status.status).toBe(200);
    expect(status.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(await status.text()).toBe('hello\n');
    expect(await (await get('/agent/view?from=claude&count=2')).text()).toBe('answers\n');
    expect(await (await get('/agent/view?from=claude')).text()).toBe('answers\n');
    expect(received).toEqual(['2', undefined]);
  });
});

describe('GET /agent/chats', () => {
  function install(deps: ConstructorParameters<typeof AgentRoutes>[0]): void {
    routes = new AgentRoutes(deps);
    routes.setEnabled(true);
    routes.onListening(base);
  }
  const get = (route: string, token: string | null = TOKEN): Promise<Response> =>
    fetch(`${base}${route}`, {
      headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    });
  const report = {
    windowId: 'ignored-by-the-dep',
    workspace: 'N:/other',
    models: ['alpha'],
    chats: [
      {
        id: 'peer-1',
        title: 'Worker',
        running: true,
        closed: false,
        awaitingApproval: false,
        modelDemand: true,
      },
    ],
  };

  it('is not registered when the window has no chats dependency', async () => {
    install({ paths: () => paths, inbox: stubInbox(), token: TOKEN });
    const res = await get('/agent/chats');
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('no route for GET /agent/chats');
  });

  it('requires a token and GET only', async () => {
    install({ paths: () => paths, inbox: stubInbox(), token: TOKEN, chats: () => report });
    expect((await get('/agent/chats', null)).status).toBe(401);
    const post = await fetch(`${base}/agent/chats`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: 'x',
    });
    expect(post.status).toBe(405);
  });

  it("answers before the sender check, with this window's id handed to the dependency", async () => {
    const seen: string[] = [];
    install({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      // A `from` this window would refuse outright: a peer has no session
      // identity, only the token, and it needs ids before it can name a chat.
      validateFrom: () => ({ ok: false, error: 'unknown sender' }),
      chats: (windowId) => {
        seen.push(windowId);
        return report;
      },
    });
    const res = await get('/agent/chats');
    expect(res.status).toBe(200);
    expect(seen).toEqual([routes.windowId]);
    expect(await res.json()).toEqual(report);
  });

  it('answers as JSON, and carries neither a tab number nor a transcript', async () => {
    install({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      chats: (windowId) => ({
        windowId,
        workspace: 'N:/work',
        models: ['alpha'],
        chats: [
          {
            id: 'peer-1',
            title: 'Worker',
            running: false,
            closed: true,
            awaitingApproval: false,
            modelDemand: false,
          },
        ],
      }),
    });
    const res = await get('/agent/chats');
    expect(res.headers.get('content-type')).toMatch(/application\/json/u);
    const text = await res.text();
    expect(JSON.parse(text).chats[0].closed).toBe(true);
    // `#N` is window-local and a transcript is what `view` exists to fetch.
    expect(text).not.toMatch(/"position"/u);
    expect(text).not.toMatch(/transcript/iu);
  });
});

describe('GET /agent/peer-view', () => {
  function install(deps: ConstructorParameters<typeof AgentRoutes>[0]): void {
    routes = new AgentRoutes(deps);
    routes.setEnabled(true);
    routes.onListening(base);
  }
  const get = (route: string, token: string | null = TOKEN): Promise<Response> =>
    fetch(`${base}${route}`, {
      headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    });
  const report = {
    windowId: 'ignored-by-the-dep',
    workspace: 'N:/other',
    conversationId: 'peer-1',
    title: 'Worker',
    closed: false,
    streaming: true,
    clamped: false,
    exchanges: [{ prompt: 'Read the plan.', answer: 'I read the plan.' }],
  };

  it('is not registered when the window has no peerView dependency', async () => {
    install({ paths: () => paths, inbox: stubInbox(), token: TOKEN });
    const res = await get('/agent/peer-view?conversation_id=peer-1');
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('no route for GET /agent/peer-view');
  });

  it('requires a token, and answers GET only', async () => {
    install({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      peerView: () => ({ ok: true, report }),
    });
    expect((await get('/agent/peer-view?conversation_id=peer-1', null)).status).toBe(401);
    const post = await fetch(`${base}/agent/peer-view?conversation_id=peer-1`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: 'x',
    });
    expect(post.status).toBe(405);
  });

  it('names the chat and the count it was asked for, before any sender check', async () => {
    const seen: unknown[] = [];
    install({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      // A peer window has no session identity to attribute a read to, so this
      // route answers on the token alone — the same rule as `/agent/chats`.
      validateFrom: () => ({ ok: false, error: 'unknown sender' }),
      peerView: (conversationId, count, windowId) => {
        seen.push([conversationId, count, windowId]);
        return { ok: true, report };
      },
    });
    const res = await get('/agent/peer-view?conversation_id=peer-1&count=3');
    expect(res.status).toBe(200);
    expect(seen).toEqual([['peer-1', 3, routes.windowId]]);
    expect(await res.json()).toEqual(report);
  });

  it('refuses a read that does not name a chat, and clamps a count too big to send', async () => {
    const counts: number[] = [];
    install({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      peerView: (_conversationId, count) => {
        counts.push(count);
        return { ok: true, report };
      },
    });
    expect((await get('/agent/peer-view')).status).toBe(400);
    expect((await get('/agent/peer-view?conversation_id=%20')).status).toBe(400);
    expect((await get('/agent/peer-view?conversation_id=peer-1&count=abc')).status).toBe(400);
    expect((await get('/agent/peer-view?conversation_id=peer-1&count=0')).status).toBe(400);
    // A count over the cap is clamped by the same parser the phone's `/view`
    // uses, so a caller that asks for 99 gets the most any window will send.
    expect((await get('/agent/peer-view?conversation_id=peer-1&count=99')).status).toBe(200);
    expect((await get('/agent/peer-view?conversation_id=peer-1&count=4')).status).toBe(200);
    expect(counts).toEqual([10, 4]);
  });

  it('forwards the window’s own 404 for a chat it does not hold', async () => {
    install({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      peerView: () => ({
        ok: false,
        status: 404 as const,
        error:
          'Forge chat "peer-9" is not open in this window. If it is open in another Forge window, send from a session linked there.',
      }),
    });
    const res = await get('/agent/peer-view?conversation_id=peer-9');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error:
        'Forge chat "peer-9" is not open in this window. If it is open in another Forge window, send from a session linked there.',
    });
  });
});

// A7 + A9: the client formats the route's JSON and takes no arguments. Bash-gated
// like the other forge.sh client tests (skipped where there is no usable bash+curl).
describe('forge.sh who against the routes (§11)', () => {
  let usable = false;
  beforeAll(async () => {
    const probe = path.join(os.tmpdir(), `forge-bash-who-${process.pid}`);
    fs.writeFileSync(probe, '');
    const bash = TEST_BASH;
    usable =
      !!bash &&
      (await new Promise<boolean>((resolve) =>
        execFile(
          bash,
          ['-c', 'test -f "$1" && command -v curl >/dev/null', '_', probe.replace(/\\/g, '/')],
          { timeout: 10_000, env: gitBashEnvironment() },
          (err) => resolve(!err),
        ),
      ));
    fs.rmSync(probe, { force: true });
  });

  function install(deps: ConstructorParameters<typeof AgentRoutes>[0]): void {
    routes = new AgentRoutes(deps);
    routes.setEnabled(true);
    routes.onListening(base);
  }

  it('prints one line per who row from the route JSON', async (ctx) => {
    if (!usable) ctx.skip();
    install({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      who: () => [
        {
          session: 'claude · Review',
          attachment: 'linked',
          activity: 'idle',
          detail: 'Review chat',
        },
        { session: 'codex · Build', attachment: 'linked', activity: 'busy', detail: 'Build chat' },
        {
          session: 'forge · Owner lane',
          attachment: 'unlinked',
          activity: 'running',
          detail: 'Owner lane',
        },
      ],
    });
    const res = await runClient(['who'], '');
    expect(res.code).toBe(0);
    expect(res.out).toContain('claude');
    expect(res.out).toContain('codex');
    expect(res.out).toContain('linked');
    expect(res.out).toContain('busy');
    expect(res.out).toContain('Build chat');
    expect(res.out).toContain('unlinked');
    expect(res.out).toContain('Owner lane');
  }, 30_000);

  it('A9: who takes no arguments (an extra arg is a usage error)', async (ctx) => {
    if (!usable) ctx.skip();
    install({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      who: () => [],
    });
    const res = await runClient(['who', 'extra'], '');
    expect(res.code).toBe(2);
  }, 30_000);
});

/**
 * An answer that was retained instead of delivered live is announced on the
 * responses the asking session gets, so a session that was restarting when its
 * answer arrived learns the answer is there. The window computes the list; the
 * response carries `WAITING_VERDICT\t<exchangeId>\t<chat label>` lines; the
 * client turns each into one sentence on stderr and leaves the body alone.
 */
describe('an answer waiting for a session', () => {
  const OWN = '00000000-0000-4000-8000-000000000401';
  const OTHER = '00000000-0000-4000-8000-000000000402';
  const EXCHANGE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  /** A title with brackets, quotes and spaces: it goes over the wire verbatim. */
  const CHAT_TITLE = 'Nightly [audit] "quoted" chat';
  const STATUS_TEXT = 'Chat: Nightly audit · c1\nState: idle\nQueued from you: 0';

  let usable = false;
  beforeAll(async () => {
    const probe = path.join(os.tmpdir(), `forge-bash-waiting-${process.pid}`);
    fs.writeFileSync(probe, '');
    const bash = TEST_BASH;
    usable =
      !!bash &&
      (await new Promise<boolean>((resolve) =>
        execFile(
          bash,
          ['-c', 'test -f "$1" && command -v curl >/dev/null', '_', probe.replace(/\\/g, '/')],
          { timeout: 10_000, env: gitBashEnvironment() },
          (err) => resolve(!err),
        ),
      ));
    fs.rmSync(probe, { force: true });
  });

  const waitingFor = (senderSessionId: string): WaitingVerdict[] =>
    senderSessionId === OWN
      ? [
          {
            exchangeId: EXCHANGE,
            senderSessionId: OWN,
            from: 'claude',
            conversationId: 'c1',
            chatLabel: CHAT_TITLE,
            verdictTs: Date.now(),
          },
        ]
      : [];

  function install(): void {
    routes.dispose();
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      // A `say` from a session identity is admitted through the link path, so
      // this window needs the two dependencies that path asks for.
      workspaceRoot: '/workspace',
      pendingReplies: new PendingAgentReplies(paths.root),
      resolveInboundAgent: async (sender) => ({
        conversationId: 'c1',
        title: 'Nightly audit',
        sender: { kind: sender.kind, sessionId: sender.sessionId, title: 'Claude session' },
        link: {
          kind: sender.kind,
          sessionId: sender.sessionId,
          title: 'Claude session',
          cwd: '/workspace',
          linkedAt: 1,
          lastUsedAt: 1,
          origin: 'first-inbound',
        },
      }),
      status: () => ({ ok: true, text: STATUS_TEXT }),
      // `to=codex` goes through the relay, which answers JSON too. Without a
      // handler here the route refuses, and the test would prove nothing.
      relayAgent: async (): Promise<AgentRelayResult> => ({
        ok: true,
        exchangeId: 'relay-ex-1',
        deliveredTo: 'a codex session',
      }),
      waitingVerdicts: waitingFor,
    });
    routes.setEnabled(true);
    routes.onListening(base);
  }

  const get = (query: string): Promise<Response> =>
    fetch(`${base}/agent/status?${query}`, { headers: { Authorization: `Bearer ${TOKEN}` } });

  /** A POST body's caller identity: the routes read `sender` from the fields,
   *  and a bare `from` carries no session to announce to. */
  const senderParam = (sessionId: string): string =>
    encodeURIComponent(JSON.stringify({ kind: 'claude', sessionId }));

  it('carries the waiting answer in a status response for its own session only', async () => {
    install();
    const own = await get(`from=claude&kind=claude&sessionId=${OWN}`);
    expect(own.status).toBe(200);
    expect(await own.text()).toBe(`${STATUS_TEXT}\nWAITING_VERDICT\t${EXCHANGE}\t${CHAT_TITLE}\n`);
    // Another session asks the same route and gets exactly the body it always got.
    const other = await get(`from=claude&kind=claude&sessionId=${OTHER}`);
    expect(await other.text()).toBe(`${STATUS_TEXT}\n`);
    // A caller with no session identity has nothing to attribute the notice to.
    const nameless = await get('from=claude');
    expect(await nameless.text()).toBe(`${STATUS_TEXT}\n`);
  });

  /** The body with the announcement taken back off: what the route answered
   *  before the waiting list existed, and what a session with nothing waiting
   *  still gets. */
  const withoutField = (body: Record<string, unknown>): Record<string, unknown> => {
    const { waiting_verdicts: announced, ...rest } = body;
    expect(announced).toBeDefined();
    return rest;
  };

  it('a say response stays valid JSON, and the field is all the answer adds', async () => {
    install();
    const own = await post(`/agent/message?from=claude&sender=${senderParam(OWN)}`, 'hello');
    expect(own.status).toBe(202);
    expect(own.body['waiting_verdicts']).toEqual([{ exchangeId: EXCHANGE, chat: CHAT_TITLE }]);
    const other = await post(`/agent/message?from=claude&sender=${senderParam(OTHER)}`, 'hello');
    expect(other.status).toBe(202);
    expect(other.body).not.toHaveProperty('waiting_verdicts');
    // Every send allocates its own id, queue position and exchange id, so those
    // three are matched loosely. Everything else is exactly the body this route
    // answered before the waiting list existed, field or no field.
    const answered = (id: string, queued: number): Record<string, unknown> => ({
      queued,
      id,
      conversationId: 'c1',
      title: 'Nightly audit',
      exchangeId: expect.any(String),
      receipt: 'Forge received your message (chat "Nightly audit")',
    });
    expect(own.body).toEqual({
      ...answered('m1', 1),
      waiting_verdicts: [{ exchangeId: EXCHANGE, chat: CHAT_TITLE }],
    });
    expect(other.body).toEqual(answered('m2', 2));
  });

  it('a relay response stays valid JSON, and the field is all the answer adds', async () => {
    install();
    const own = await post(
      `/agent/message?from=claude&to=codex&sender=${senderParam(OWN)}`,
      'hello',
    );
    expect(own.status).toBe(202);
    expect(own.body['relayed']).toBe(true);
    expect(own.body['waiting_verdicts']).toEqual([{ exchangeId: EXCHANGE, chat: CHAT_TITLE }]);
    const other = await post(
      `/agent/message?from=claude&to=codex&sender=${senderParam(OTHER)}`,
      'hello',
    );
    expect(other.status).toBe(202);
    expect(other.body).not.toHaveProperty('waiting_verdicts');
    expect(other.body).toEqual(withoutField(own.body));
  });

  it('forge.sh prints the notice on stderr and leaves the body on stdout', async (ctx) => {
    if (!usable) ctx.skip();
    install();
    const run = await runClientDetailed(
      ['status', 'claude'],
      '',
      { CLAUDE_CODE_SESSION_ID: OWN },
      30_000,
    );
    expect(run.code).toBe(0);
    expect(run.stdout).toBe(`${STATUS_TEXT}\n`);
    expect(run.stderr).toBe(
      `forge.sh: an answer is waiting for you from chat "${CHAT_TITLE}" (exchange ${EXCHANGE}), ` +
        `not seen live. Read it with: forge.sh read-verdict claude ${EXCHANGE}\n`,
    );
  });

  it('forge.sh say keeps its JSON on stdout and puts the notice on stderr', async (ctx) => {
    if (!usable) ctx.skip();
    install();
    const run = await runClientDetailed(
      ['say', 'claude'],
      'hello Forge\n',
      { CLAUDE_CODE_SESSION_ID: OWN },
      30_000,
    );
    expect(run.code).toBe(0);
    // stdout is exactly the JSON Forge sent, the waiting field included.
    const parsed = JSON.parse(run.stdout) as Record<string, unknown>;
    expect(parsed).toMatchObject({ queued: 1, id: 'm1' });
    expect(parsed['waiting_verdicts']).toEqual([{ exchangeId: EXCHANGE, chat: CHAT_TITLE }]);
    expect(run.stderr).toBe(
      `forge.sh: an answer is waiting for you from chat "${CHAT_TITLE}" (exchange ${EXCHANGE}), ` +
        `not seen live. Read it with: forge.sh read-verdict claude ${EXCHANGE}\n`,
    );
  });

  it('announces nothing when the window has no waiting answer for that session', async () => {
    routes.dispose();
    routes = new AgentRoutes({
      paths: () => paths,
      inbox: stubInbox(),
      token: TOKEN,
      status: () => ({ ok: true, text: STATUS_TEXT }),
    });
    routes.setEnabled(true);
    routes.onListening(base);
    const response = await get(`from=claude&kind=claude&sessionId=${OWN}`);
    expect(await response.text()).toBe(`${STATUS_TEXT}\n`);
  });
});
