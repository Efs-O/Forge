import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentBoardStore } from '../../src/agentMesh/board/agentBoardStore';
import { resetAgentBoardSizeWarningForTests } from '../../src/agentMesh/board/agentBoardPost';
import { makeAgentBoardTools } from '../../src/tools/agentBoardTools';
import { wrapUntrusted } from '../../src/tools/untrustedText';

const roots: string[] = [];
function make() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-board-tools-'));
  roots.push(root);
  const store = new AgentBoardStore({ root, board: 'repo', now: () => 1_700_000_000_000 });
  const tools = makeAgentBoardTools({
    getStore: async () => store,
    getConfig: () => ({ agent_bus: { enabled: true } }),
  });
  return { store, post: tools[0]!, read: tools[1]! };
}
afterEach(() => {
  resetAgentBoardSizeWarningForTests();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('agent board tools', () => {
  it('does not accept a model-supplied identity and marks the post as cross-chat egress', () => {
    const { post, read } = make();
    expect(post.definition.function.parameters.properties).not.toHaveProperty('from');
    expect(post.definition.function.parameters.properties).not.toHaveProperty('name');
    expect(post.definition.function.parameters.properties).not.toHaveProperty('agent');
    expect(read.definition.function.parameters.properties).not.toHaveProperty('from');
    expect(read.definition.function.parameters.properties).not.toHaveProperty('name');
    expect(read.definition.function.parameters.properties).not.toHaveProperty('agent');
    expect(post.reachesOut).toBe('cross_chat');
    expect(read.untrustedResult).toBeUndefined();
  });

  it('refuses to post when the running chat identity is missing', async () => {
    const { post } = make();
    expect(await post.handler({ title: 'T', body: 'x' })).toBe(
      'board_post needs a running chat; no chat id was passed',
    );
  });

  it('pins the specified literal refusals', async () => {
    const { store, post } = make();
    const caller = { conversationId: 'poster' } as never;
    expect(await post.handler({ thread: 'missing', body: 'x' }, caller)).toBe(
      'no board thread missing on this board (threads: 0)',
    );
    expect(await post.handler({ body: 'x' }, caller)).toBe('title is required to start a thread');
    expect(await post.handler({ body: 'x'.repeat(16_001), title: 'T' }, caller)).toBe(
      'body is 16001 characters; the limit is 16000',
    );
    const started = await store.append({
      threadId: 'closed',
      from: { kind: 'owner', id: 'owner', name: 'owner' },
      kind: 'start',
      title: 'Closed',
      body: 'x',
    });
    await store.append({ threadId: 'closed', from: started.from, kind: 'close' });
    expect(await post.handler({ thread: 'closed', body: 'x' }, caller)).toBe(
      'thread closed is closed; start a new one',
    );
    fs.appendFileSync(
      store.logPath,
      `${JSON.stringify({ seq: 10, eventId: 'other-board', ts: Date.now(), board: 'elsewhere', threadId: 'elsewhere', from: { kind: 'owner', id: 'owner', name: 'owner' }, kind: 'start', title: 'Elsewhere', body: 'x' })}\n`,
    );
    expect(await post.handler({ thread: 'elsewhere', body: 'x' }, caller)).toBe(
      "thread elsewhere belongs to another repository's board",
    );
    const now = Date.now();
    for (let seq = 1; seq <= 200; seq++) {
      fs.appendFileSync(
        store.logPath,
        `${JSON.stringify({ seq: 20 + seq, eventId: `busy-${seq}`, ts: now, board: 'repo', threadId: 'busy', from: { kind: 'owner', id: 'owner', name: 'owner' }, kind: seq === 1 ? 'start' : 'post', ...(seq === 1 ? { title: 'Busy' } : {}), body: 'x' })}\n`,
      );
    }
    expect(await post.handler({ thread: 'busy', body: 'x' }, caller)).toBe(
      'thread busy has 200 posts in the last hour; wait or start a new thread',
    );
    for (let seq = 1; seq <= 49; seq++) {
      fs.appendFileSync(
        store.logPath,
        `${JSON.stringify({ seq: 300 + seq, eventId: `open-${seq}`, ts: now, board: 'repo', threadId: `open-${seq}`, from: { kind: 'owner', id: 'owner', name: 'owner' }, kind: 'start', title: 'Open', body: 'x' })}\n`,
      );
    }
    expect(await post.handler({ body: 'x', title: 'Too many' }, caller)).toBe(
      'this board has 50 open threads; close one first',
    );
  });

  it('stores the raw body and wraps title and body when read', async () => {
    const { store, post, read } = make();
    const result = await post.handler({ title: 'A\nB', body: 'hello' }, {
      conversationId: 'chat-id',
    } as never);
    expect(result).toContain('posted seq 1');
    expect(store.readEvents()[0]?.body).toBe('hello');
    const text = await read.handler({ thread: store.readEvents()[0]?.threadId });
    expect(text).toBe(
      [
        wrapUntrusted('A B', 'Agent board thread title'),
        `[1] ${new Date(1_700_000_000_000).toISOString()} chat-id`,
        wrapUntrusted('hello', 'Board post by chat-id'),
        'last seq 1',
      ].join('\n'),
    );
  });

  it('pages forward after since_seq and respects the result budget', async () => {
    const { store, read } = make();
    for (let seq = 1; seq <= 4; seq++)
      await store.append({
        threadId: 't',
        from: { kind: 'owner', id: 'o', name: 'owner' },
        kind: seq === 1 ? 'start' : 'post',
        ...(seq === 1 ? { title: 'T' } : {}),
        body: `message ${seq}`,
        ts: seq,
      });
    const forward = await read.handler({ thread: 't', since_seq: 2 });
    expect(forward).toContain('[3]');
    expect(forward).toContain('[4]');
    expect(forward).not.toContain('[1]');
    const limited = await read.handler({ thread: 't' }, {
      outputLimits: { resultPageChars: 220 },
    } as never);
    expect(limited.length).toBeLessThanOrEqual(220);
  });

  it('keeps the opening post and skipped-range hint in a default page, and cuts a long post', async () => {
    const { store, read } = make();
    for (let seq = 1; seq <= 8; seq++)
      await store.append({
        threadId: 'pages',
        from: { kind: 'owner', id: 'owner', name: 'owner' },
        kind: seq === 1 ? 'start' : 'post',
        ...(seq === 1 ? { title: 'Pages' } : {}),
        body: `message ${seq} ${'x'.repeat(24)}`,
        ts: seq,
      });
    const page = await read.handler({ thread: 'pages' }, {
      outputLimits: { resultPageChars: 600 },
    } as never);
    expect(page).toContain('[1]');
    expect(page).toContain('posts ');
    expect(page.length).toBeLessThanOrEqual(600);
    const cut = await read.handler({ thread: 'pages', since_seq: 0 }, {
      outputLimits: { resultPageChars: 190 },
    } as never);
    expect(cut).toContain('[cut: ');
    expect(cut.length).toBeLessThanOrEqual(190);
  });

  it('stores the twenty-first wake without waking and rate-limits owner notices', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-board-wakes-'));
    roots.push(root);
    const store = new AgentBoardStore({ root, board: 'repo' });
    const now = Date.now();
    for (let seq = 1; seq <= 20; seq++) {
      fs.appendFileSync(
        store.logPath,
        `${JSON.stringify({ seq, eventId: `wake-${seq}`, ts: now, board: 'repo', threadId: 'wakes', from: { kind: 'owner', id: 'owner', name: 'owner' }, kind: seq === 1 ? 'start' : 'post', ...(seq === 1 ? { title: 'Wakes' } : {}), body: 'x', to: `chat-${seq % 2 ? 'A' : 'B'}` })}\n`,
      );
    }
    const wake = vi.fn(async () => 'should not run');
    const notifyOwner = vi.fn(async () => ({ kind: 'queued' as const }));
    const [post] = makeAgentBoardTools({
      getStore: async () => store,
      getConfig: () => ({ agent_bus: { enabled: true } }),
      wake,
      notifyOwner,
    });
    expect(
      await post!.handler({ thread: 'wakes', body: 'stored', to: 'chat-A' }, {
        conversationId: 'sender',
      } as never),
    ).toBe('posted seq 21 in "Wakes" (wakes) posted; not woken (wake limit for this thread)');
    expect(wake).not.toHaveBeenCalled();
    const started = await post!.handler({ title: 'Owner notice', body: 'first', to: 'owner' }, {
      conversationId: 'sender',
    } as never);
    const threadId = /\(([^)]+)\)/u.exec(String(started))?.[1];
    expect(started).toContain('owner notified');
    await post!.handler({ thread: threadId, body: 'second', to: 'owner' }, {
      conversationId: 'sender',
    } as never);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
  });

  it('uses the live chat title in the exact wake text', async () => {
    const { store } = make();
    const wake = vi.fn(async () => 'woken');
    const [tool] = makeAgentBoardTools({
      getStore: async () => store,
      getConfig: () => ({ agent_bus: { enabled: true } }),
      getChatTitle: () => 'Research chat',
      wake,
    });
    const result = await tool!.handler({ title: 'Topic', body: 'hello', to: 'target-chat' }, {
      conversationId: 'sender-id',
    } as never);
    const threadId = store.readThreads()[0]!.id;
    expect(result).toBe(`posted seq 1 in "Topic" (${threadId}) woken`);
    expect(wake.mock.calls[0]?.[1]).toBe(
      `New post in board thread "Topic" (${threadId}) from Research chat. Read it with board_read (load_tool_group agents first if it is not loaded).`,
    );
  });

  it('warns once after the configured file-size threshold using the owner notifier', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-board-size-'));
    roots.push(root);
    const store = new AgentBoardStore({ root, board: 'repo', sizeWarningBytes: 1 });
    const notifyOwner = vi.fn(async () => ({ kind: 'queued' as const }));
    const [post] = makeAgentBoardTools({
      getStore: async () => store,
      getConfig: () => ({ agent_bus: { enabled: true } }),
      notifyOwner,
    });
    await post!.handler({ title: 'Large', body: 'x' }, { conversationId: 'sender' } as never);
    await post!.handler({ thread: store.readThreads()[0]?.id, body: 'again' }, {
      conversationId: 'sender',
    } as never);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    expect(notifyOwner).toHaveBeenCalledWith(
      'The agent board file is 1 MiB (over 32 MiB). Old threads are kept; compaction is not built yet.',
    );
  });

  it('does not advertise tools with the bus disabled', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-board-off-'));
    roots.push(root);
    const store = new AgentBoardStore({ root, board: 'repo' });
    const [post, read] = makeAgentBoardTools({
      getStore: async () => store,
      getConfig: () => ({ agent_bus: { enabled: false } }),
    });
    expect(post?.advertise?.()).toBe(false);
    expect(read?.advertise?.()).toBe(false);
  });
});
