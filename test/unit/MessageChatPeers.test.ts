/**
 * The peer half of `message_chat`: finding the other windows on this machine and
 * posting to one of their chats. These tests run against real endpoint files in
 * a temporary bus folder and a real loopback server, because the two things that
 * matter here are "which windows are actually alive" and "a window that does not
 * answer is reported, not hung on".
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { peerRequest, type PeerAnswer } from '../../src/agentMesh/bus/peerHttp';
import { writeWindowEndpoint } from '../../src/agentMesh/bus/windowEndpoints';
import {
  chatLabel,
  discoverPeers,
  folderName,
  matchPeerWindow,
  peerWindowListLabel,
  NO_FOLDER_LABEL,
  peerContextFor,
  formatPeerSection,
  windowLabel,
  peerWindowTarget,
  postPeerMessage,
  ChatsReportSchema,
  type PeerWindow,
} from '../../src/tools/messageChatPeers';
import { findPeerChat } from '../../src/tools/messageChatPeerTarget';

const TOKEN = 'a'.repeat(32);
const WINDOW_A = '11111111-1111-4111-8111-111111111111';
const WINDOW_B = '22222222-2222-4222-8222-222222222222';
const WINDOW_DEAD = '33333333-3333-4333-8333-333333333333';
const WINDOW_SILENT = '44444444-4444-4444-8444-444444444444';
const WINDOW_TRICKLE = '55555555-5555-4555-8555-555555555555';
const WINDOW_JUNK = '66666666-6666-4666-8666-666666666666';

/** What a `POST /agent/message` caller asks the peer's body to be: an object,
 *  holding whatever that window chose to name. Strict reads of those names are
 *  `readPeerAcceptance`'s, not the transport's. */
const AnyObjectBody = z.record(z.string(), z.unknown());

let busRoot: string;
const servers: http.Server[] = [];
/** What the live fake window answers for `GET /agent/chats`, mutable per test. */
let report: { windowId: string; workspace: string; models: string[]; chats: unknown[] } = {
  windowId: WINDOW_A,
  workspace: 'N:/repo-a',
  models: ['alpha'],
  chats: [],
};
let seenAuth: string[] = [];

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : 0);
    });
  });
}

beforeAll(async () => {
  busRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-peer-endpoints-'));
  const live = http.createServer((req, res) => {
    seenAuth.push(String(req.headers.authorization ?? ''));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(report));
  });
  const livePort = await listen(live);
  servers.push(live);
  // A window whose endpoint file is there and whose pid is alive, but whose
  // socket is closed: the port nothing listens on.
  const deadPort = 1;
  void deadPort;
  writeWindowEndpoint(busRoot, {
    windowId: WINDOW_A,
    url: `http://127.0.0.1:${livePort}`,
    token: TOKEN,
    pid: process.pid,
  });
  writeWindowEndpoint(busRoot, {
    windowId: WINDOW_DEAD,
    url: 'http://127.0.0.1:1',
    token: TOKEN,
    pid: process.pid,
  });
});

afterAll(() => {
  for (const server of servers) server.close();
  fs.rmSync(busRoot, { recursive: true, force: true });
});

const ctx = { busRoot: '', windowId: WINDOW_B, workspaceRoot: 'N:/repo-b' };

describe('peer discovery', () => {
  it('lists a live window with the chats it reported, and posts with its own token', async () => {
    report = {
      windowId: WINDOW_A,
      workspace: 'N:/repo-a',
      models: ['alpha'],
      chats: [
        { id: 'chat-1', title: 'Worker', running: true, closed: false, awaitingApproval: false },
        { id: 'chat-2', title: 'Old run', running: false, closed: true, awaitingApproval: false },
      ],
    };
    seenAuth = [];
    const { peers, unreachable } = await discoverPeers({ ...ctx, busRoot });
    expect(peers.map((peer) => peer.windowId)).toEqual([WINDOW_A]);
    expect(peers[0]!.chats.map((chat) => [chat.id, chat.closed])).toEqual([
      ['chat-1', false],
      ['chat-2', true],
    ]);
    // The dead socket is reported, not guessed at, and it never blocks the call.
    expect(unreachable.map((entry) => entry.windowId)).toEqual([WINDOW_DEAD]);
    expect(unreachable[0]!.reason).not.toBe('');
    expect(seenAuth).toEqual([`Bearer ${TOKEN}`]);
  });

  it('does not treat a second window on this folder as a peer', async () => {
    report = { windowId: WINDOW_A, workspace: 'N:/repo-b', models: [], chats: [] };
    const { peers } = await discoverPeers({ ...ctx, busRoot });
    expect(peers).toEqual([]);
  });

  it('keeps a second window on this folder when the caller is counting it (BL-075)', async () => {
    report = {
      windowId: WINDOW_A,
      workspace: 'N:/repo-b',
      models: [],
      chats: [
        {
          id: 'chat-9',
          title: 'Other window',
          running: true,
          closed: false,
          awaitingApproval: false,
        },
      ],
    };
    // The running-chat cap has to see that window: a chat it holds between model
    // calls is in neither window's own demand list, and dropping the window
    // counted the engine as freer than it is.
    const { peers } = await discoverPeers({ ...ctx, busRoot }, undefined, {
      includeSameWorkspacePeers: true,
    });
    expect(peers.map((peer) => peer.windowId)).toEqual([WINDOW_A]);
    expect(peers[0]!.chats.map((chat) => chat.id)).toEqual(['chat-9']);
  });

  it('lists a window that has no folder open, and names it (BUG-26)', async () => {
    report = { windowId: WINDOW_A, workspace: '', models: [], chats: [] };
    const { peers, unreachable } = await discoverPeers({ ...ctx, busRoot });
    // It used to land in `unreachable` as "answered with a chat list this Forge
    // could not read", which left no way to tell it from a broken peer.
    expect(unreachable.map((entry) => entry.windowId)).not.toContain(WINDOW_A);
    const peer = peers.find((entry) => entry.windowId === WINDOW_A);
    expect(peer).toBeDefined();
    const shortId = WINDOW_A.slice(0, 8);
    expect(peerWindowListLabel(peer!)).toBe(`${NO_FOLDER_LABEL} (window ${shortId})`);
    expect(windowLabel(peer!)).toBe(`${NO_FOLDER_LABEL} (${shortId})`);
    const byId = matchPeerWindow(peers, shortId);
    expect('peer' in byId ? byId.peer.windowId : byId.refusal).toBe(WINDOW_A);
    const byLabel = matchPeerWindow(peers, NO_FOLDER_LABEL);
    expect('peer' in byLabel ? byLabel.peer.windowId : byLabel.refusal).toBe(WINDOW_A);
  });

  it('matches a peer chat by its full id or an 8-character prefix', async () => {
    report = {
      windowId: WINDOW_A,
      workspace: 'N:/repo-a',
      models: [],
      chats: [
        {
          id: 'aaaa1111-1111-4111-8111-111111111111',
          title: 'Worker',
          running: false,
          closed: false,
          awaitingApproval: false,
        },
      ],
    };
    const { peers } = await discoverPeers({ ...ctx, busRoot });
    const found = findPeerChat(peers, 'aaaa1111-1111-4111-8111-111111111111');
    expect(found?.chat.title).toBe('Worker');
    expect(findPeerChat(peers, 'AAAA1111')).toMatchObject({
      chat: { id: 'aaaa1111-1111-4111-8111-111111111111' },
    });
    expect(findPeerChat(peers, 'aaaa111')).toBeUndefined();
    expect(findPeerChat(peers, 'worker')).toBeUndefined();
    expect(findPeerChat(peers, '#1')).toBeUndefined();
  });
});

describe('peer list formatting', () => {
  it('lists every peer chat, with open chats before closed chats', () => {
    const peer: PeerWindow = {
      windowId: WINDOW_A,
      url: 'http://127.0.0.1:1',
      token: TOKEN,
      workspace: 'N:/repo-a',
      models: [],
      chats: [
        {
          id: 'closed-1',
          title: 'Closed 1',
          running: false,
          closed: true,
          awaitingApproval: false,
          modelDemand: false,
        },
        {
          id: 'open-2',
          title: 'Open two',
          running: false,
          closed: false,
          awaitingApproval: false,
          modelDemand: false,
        },
        {
          id: 'closed-2',
          title: 'Closed 2',
          running: false,
          closed: true,
          awaitingApproval: false,
          modelDemand: false,
        },
        {
          id: 'closed-3',
          title: 'Closed 3',
          running: false,
          closed: true,
          awaitingApproval: false,
          modelDemand: false,
        },
        {
          id: 'closed-4',
          title: 'Closed 4',
          running: false,
          closed: true,
          awaitingApproval: false,
          modelDemand: false,
        },
        {
          id: 'closed-5',
          title: 'Closed 5',
          running: false,
          closed: true,
          awaitingApproval: false,
          modelDemand: false,
        },
        {
          id: 'closed-6',
          title: 'Closed 6',
          running: false,
          closed: true,
          awaitingApproval: false,
          modelDemand: false,
        },
        {
          id: 'closed-7',
          title: 'Closed 7',
          running: false,
          closed: true,
          awaitingApproval: false,
          modelDemand: false,
        },
        {
          id: 'closed-8',
          title: 'Closed 8',
          running: false,
          closed: true,
          awaitingApproval: false,
          modelDemand: false,
        },
        {
          id: 'open-1',
          title: 'Open one',
          running: true,
          model: 'strata-flash',
          closed: false,
          awaitingApproval: false,
          modelDemand: true,
        },
      ],
    };

    const result = formatPeerSection([peer], []);

    expect(result).toBe(
      [
        '',
        'Other windows:',
        'repo-a (N:/repo-a) — 10 chat(s):',
        '  Open two · idle · id open-2',
        '  Open one · running · strata-flash · id open-1',
        '  Closed 1 · closed · id closed-1',
        '  Closed 2 · closed · id closed-2',
        '  Closed 3 · closed · id closed-3',
        '  Closed 4 · closed · id closed-4',
        '  Closed 5 · closed · id closed-5',
        '  Closed 6 · closed · id closed-6',
        '  Closed 7 · closed · id closed-7',
        '  Closed 8 · closed · id closed-8',
        'Address a chat in another window by its id; `#N` is this window only.',
      ].join('\n'),
    );
  });
});

/** A window that never finishes answering is the case that would otherwise hang
 *  `list`: the socket timeout measures inactivity, so a body that keeps arriving
 *  never trips it, and only a deadline over the whole call ends the wait. These
 *  three answer badly on purpose, in a bus folder of their own, so the healthy
 *  tests above keep asserting against a window that behaves. */
describe('a peer that misbehaves', () => {
  let root: string;
  let junkAsked = 0;
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-peer-misbehaved-'));
    const silent = http.createServer(() => {
      // Holds the socket open and never writes a byte.
    });
    const trickle = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"windowId":"');
      const keep = setInterval(() => res.write('x'), 100);
      res.on('close', () => clearInterval(keep));
    });
    const junk = http.createServer((_req, res) => {
      junkAsked++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    const bad = [
      [WINDOW_SILENT, silent],
      [WINDOW_TRICKLE, trickle],
      [WINDOW_JUNK, junk],
    ] as const;
    for (const [windowId, server] of bad) {
      const port = await listen(server);
      servers.push(server);
      writeWindowEndpoint(root, {
        windowId,
        url: `http://127.0.0.1:${port}`,
        token: TOKEN,
        pid: process.pid,
      });
    }
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('reports a silent, a trickling and a malformed window instead of hanging', async () => {
    const started = Date.now();
    const { peers, unreachable } = await discoverPeers({
      busRoot: root,
      windowId: WINDOW_B,
      workspaceRoot: 'N:/repo-b',
    });
    const took = Date.now() - started;
    expect(peers).toEqual([]);
    const reasons = new Map(unreachable.map((entry) => [entry.windowId, entry.reason]));
    expect([...reasons.keys()].sort()).toEqual([WINDOW_JUNK, WINDOW_SILENT, WINDOW_TRICKLE].sort());
    expect(reasons.get(WINDOW_SILENT)).toContain('5s');
    expect(reasons.get(WINDOW_TRICKLE)).toContain('5s');
    expect(reasons.get(WINDOW_JUNK)).toContain('could not read');
    // A trickling body keeps the socket active, so this can only be the
    // whole-call deadline: without it the call would still be open right here.
    expect(took).toBeLessThan(9_000);
  }, 30_000);

  it('ends a call the moment the turn is cancelled, instead of waiting out the deadline', async () => {
    const started = Date.now();
    const cancelled = new AbortController();
    const inFlight = discoverPeers(
      { busRoot: root, windowId: WINDOW_B, workspaceRoot: 'N:/repo-b' },
      cancelled.signal,
    );
    setTimeout(() => cancelled.abort(), 200);
    const { peers, unreachable } = await inFlight;
    expect(peers).toEqual([]);
    expect(unreachable.map((entry) => entry.reason)).toContain(
      'cancelled before the peer answered',
    );
    expect(Date.now() - started).toBeLessThan(4_000);
  }, 30_000);

  it('sends nothing at all to a window when the turn was already cancelled', async () => {
    const before = junkAsked;
    const cancelled = new AbortController();
    cancelled.abort();
    const { peers, unreachable } = await discoverPeers(
      { busRoot: root, windowId: WINDOW_B, workspaceRoot: 'N:/repo-b' },
      cancelled.signal,
    );
    expect(peers).toEqual([]);
    expect(unreachable.map((entry) => entry.reason)).toContain(
      'cancelled before the peer was asked',
    );
    expect(junkAsked).toBe(before);
  });
});

describe('peer requests', () => {
  it('refuses to post a message that does not name its chat', async () => {
    const peer: PeerWindow = {
      windowId: WINDOW_A,
      url: 'http://127.0.0.1:1',
      token: TOKEN,
      workspace: 'N:/repo-a',
      models: [],
      chats: [],
    };
    const refused = await postPeerMessage(peer, { from: 'peer chat' }, 'text');
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error('unreachable');
    expect(refused.error).toContain('must name its chat');
  });

  it('calls an answer lost after the headers an outcome that may have landed', async () => {
    // The headers are out and the body never arrives: whether that window took
    // the message is exactly what this window cannot tell, so a caller may not
    // refund its counters on the strength of the socket closing.
    const headersOnly = http.createServer((_req, res) => {
      res.writeHead(202, { 'Content-Type': 'application/json' });
    });
    const port = await listen(headersOnly);
    servers.push(headersOnly);
    const cancelled = new AbortController();
    const inFlight = peerRequest(
      'POST',
      { url: `http://127.0.0.1:${port}`, token: TOKEN },
      '/agent/message?new_chat=true',
      'text',
      5_000,
      AnyObjectBody,
      cancelled.signal,
    );
    setTimeout(() => cancelled.abort(), 200);
    const answer = await inFlight;
    expect(answer.ok).toBe(false);
    if (answer.ok) throw new Error('unreachable');
    expect(answer.error).toContain('cancelled');
    expect(answer.uncertain).toBe(true);
  }, 10_000);

  /**
   * The body a peer sends is another process's bytes — another Forge build, a
   * proxy, or this route answering something else — so `peerRequest` validates
   * it against the schema its caller names. A body that parses but does not
   * match has to be refused the same way a body that is not JSON is, and stay
   * `uncertain`: for a POST the message may already be queued over there.
   */
  describe('a body checked against the schema the caller asked for', () => {
    let schemaPort = 0;

    beforeAll(async () => {
      const answering = http.createServer((req, res) => {
        const route = req.url ?? '';
        if (route.startsWith('/500-error-body')) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end('{"error":"that window is mid-turn"}');
          return;
        }
        if (route.startsWith('/500-error-not-a-string')) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end('{"error":42}');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (route.startsWith('/not-json')) {
          res.end('<html>a proxy answered for the window</html>');
        } else if (route.startsWith('/wrong-shape')) {
          // Parses as JSON; `id` is not a string, and the report's own identity
          // fields are missing.
          res.end('{"chats":[{"id":12}]}');
        } else {
          res.end(
            JSON.stringify({
              windowId: WINDOW_A,
              workspace: 'N:/repo-a',
              models: [],
              chats: [],
            }),
          );
        }
      });
      schemaPort = await listen(answering);
      servers.push(answering);
    });

    const ask = (route: string): Promise<PeerAnswer<z.infer<typeof ChatsReportSchema>>> =>
      peerRequest(
        'GET',
        { url: `http://127.0.0.1:${schemaPort}`, token: TOKEN },
        route,
        undefined,
        5_000,
        ChatsReportSchema,
      );

    it('accepts the body the real report type writes, defaults filled in', async () => {
      const answer = await ask('/agent/chats');
      expect(answer.ok).toBe(true);
      if (!answer.ok) throw new Error('unreachable');
      expect(answer.value).toEqual({
        windowId: WINDOW_A,
        workspace: 'N:/repo-a',
        models: [],
        chats: [],
      });
    });

    it('refuses a body that parses but has the wrong shape, and names the field', async () => {
      const answer = await ask('/wrong-shape');
      expect(answer.ok).toBe(false);
      if (answer.ok) throw new Error('unreachable');
      // Still a 200 from that window: what failed is the shape, not the call.
      expect(answer.status).toBe(200);
      expect(answer.error).toContain('could not read');
      expect(answer.error).toContain('chats.0.id');
      // A POST that got this far may already be queued, so the counters stay.
      expect(answer.uncertain).toBe(true);
    });

    it('keeps saying the body is not JSON when it is not JSON', async () => {
      const answer = await ask('/not-json');
      expect(answer.ok).toBe(false);
      if (answer.ok) throw new Error('unreachable');
      expect(answer.error).toBe('the peer answered with something that is not JSON');
    });

    it('reads the reason out of an error body shaped { error?: string }', async () => {
      const answer = await ask('/500-error-body');
      expect(answer.ok).toBe(false);
      if (answer.ok) throw new Error('unreachable');
      expect(answer.status).toBe(500);
      expect(answer.error).toBe('that window is mid-turn');
      expect(answer.uncertain).toBe(true);
    });

    it('falls back to the raw body when the error field is not a string', async () => {
      const answer = await ask('/500-error-not-a-string');
      expect(answer.ok).toBe(false);
      if (answer.ok) throw new Error('unreachable');
      expect(answer.error).toBe('{"error":42}');
    });
  });
});

describe('the window a `new` is aimed at', () => {
  const peerA: PeerWindow = {
    windowId: WINDOW_A,
    url: 'http://127.0.0.1:1',
    token: TOKEN,
    workspace: 'N:/repo-b',
    models: [],
    chats: [],
  };
  const peerB: PeerWindow = { ...peerA, windowId: WINDOW_B, workspace: 'N:/other/repo-b' };

  it('matches names and labels it prints, including a unique window id prefix', () => {
    expect(matchPeerWindow([peerA], 'repo-b')).toEqual({ peer: peerA });
    expect(matchPeerWindow([peerA], 'N:/repo-b')).toEqual({ peer: peerA });
    expect(matchPeerWindow([peerA], WINDOW_A)).toEqual({ peer: peerA });
    expect(matchPeerWindow([peerA], '  repo-b  ')).toEqual({ peer: peerA });
    expect(matchPeerWindow([peerA], WINDOW_A.slice(0, 8))).toEqual({ peer: peerA });
    expect(matchPeerWindow([peerA], peerWindowListLabel(peerA))).toEqual({ peer: peerA });
    expect(matchPeerWindow([peerA], windowLabel(peerA))).toEqual({ peer: peerA });
  });

  it('round-trips every reachable list label and refusal window label', () => {
    const peers = [peerA, { ...peerB, workspace: 'N:/repo-c' }];
    const section = formatPeerSection(peers, []);
    expect(section).toBe(
      '\nOther windows:\nrepo-b (N:/repo-b) — 0 chat(s):\nrepo-c (N:/repo-c) — 0 chat(s):\n' +
        'Address a chat in another window by its id; `#N` is this window only.',
    );
    const listLabels = section
      .split('\n')
      .filter((line) => line.endsWith(' — 0 chat(s):'))
      .map((line) => line.slice(0, -' — 0 chat(s):'.length));
    expect(listLabels).toEqual(peers.map(peerWindowListLabel));
    for (const [index, peer] of peers.entries()) {
      expect(matchPeerWindow(peers, listLabels[index] ?? '')).toEqual({ peer });
      const refusalLabel = windowLabel(peer);
      expect(refusalLabel).toBe(
        `${peer.workspace.endsWith('c') ? 'repo-c' : 'repo-b'} (${peer.windowId.slice(0, 8)})`,
      );
      expect(matchPeerWindow(peers, refusalLabel)).toEqual({ peer });
    }
  });

  it('refuses a name that fits two windows, and one that fits none', () => {
    expect(matchPeerWindow([peerA, peerB], 'repo-b')).toMatchObject({
      refusal: expect.stringContaining('matches more than one window'),
    });
    const none = matchPeerWindow([peerA, peerB], 'nowhere');
    expect(none).toMatchObject({ refusal: expect.stringContaining('no other Forge window') });
    // The refusal names what IS there, so the caller can pick from it.
    if ('refusal' in none) expect(none.refusal).toContain('repo-b');
    const samePrefix = { ...peerB, windowId: `${WINDOW_A.slice(0, 8)}-other` };
    expect(matchPeerWindow([peerA, samePrefix], WINDOW_A.slice(0, 8))).toMatchObject({
      refusal: expect.stringContaining('matches more than one window'),
    });
  });

  it('names a Windows-shaped folder by its basename on any platform', () => {
    // On Ubuntu a `\` is a legal filename character, so splitting by hand would
    // have answered with the whole path instead of the folder.
    expect(folderName('N:\\repo\\b')).toBe('b');
    expect(folderName('N:/repo-b')).toBe('repo-b');
    expect(folderName('N:/repo-b/')).toBe('repo-b');
    expect(folderName('/home/alice/repo-a')).toBe('repo-a');
  });

  it('says which switch would let this window name a window at all', async () => {
    const refused = await peerWindowTarget('repo-b', undefined, async () => ({
      peers: [],
      unreachable: [],
    }));
    expect(refused).toMatchObject({ refusal: expect.stringContaining('agent_bus.enabled') });
  });
});

describe('the sender label a peer sees', () => {
  it('never collides with a name a window routes by session, and never outgrows the rule', () => {
    for (const title of ['claude', 'codex', 'copilot', 'forge', 'Codex: task', '🧪 x'.repeat(20)]) {
      const label = chatLabel(title);
      expect(label).not.toMatch(/^(claude|codex|copilot|forge)$/iu);
      expect(label.length).toBeLessThanOrEqual(40);
      expect(label).toMatch(/^[0-9A-Za-z ._-]+$/u);
    }
    expect(chatLabel('')).toBe('peer chat');
  });
});

describe("this window's own bus address", () => {
  it('is absent until the bus is up here, and while the config has it off', () => {
    const self = { busRoot, windowId: WINDOW_B, workspaceRoot: 'N:/repo-b' };
    expect(peerContextFor(() => ({ agent_bus: { enabled: true } }) as never)).toBeUndefined();
    expect(
      peerContextFor(() => ({ agent_bus: { enabled: false } }) as never, self),
    ).toBeUndefined();
    expect(peerContextFor(() => undefined, self)).toBeUndefined();
    expect(peerContextFor(() => ({ agent_bus: { enabled: true } }) as never, self)).toEqual({
      busRoot,
      windowId: WINDOW_B,
      workspaceRoot: 'N:/repo-b',
    });
  });
});
