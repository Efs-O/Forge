import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentBoardStore } from '../../src/agentMesh/board/agentBoardStore';
import { makeAgentBoardTools } from '../../src/tools/agentBoardTools';
import { wrapUntrusted } from '../../src/tools/untrustedText';

const roots: string[] = [];
function make() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-board-tools-'));
  roots.push(root);
  const store = new AgentBoardStore({ root, board: 'repo', now: () => 1_700_000_000_000 });
  const tools = makeAgentBoardTools({ getStore: async () => store, getConfig: () => ({ agent_bus: { enabled: true } }) });
  return { store, post: tools[0]!, read: tools[1]! };
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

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

  it('pins the specified literal refusals', async () => {
    const { store, post } = make();
    expect(await post.handler({ thread: 'missing', body: 'x' })).toBe('no board thread missing on this board (threads: 0)');
    expect(await post.handler({ body: 'x' })).toBe('title is required to start a thread');
    expect(await post.handler({ body: 'x'.repeat(16_001), title: 'T' })).toBe('body is 16001 characters; the limit is 16000');
    const started = await store.append({ threadId: 'closed', from: { kind: 'owner', id: 'owner', name: 'owner' }, kind: 'start', title: 'Closed', body: 'x' });
    await store.append({ threadId: 'closed', from: started.from, kind: 'close' });
    expect(await post.handler({ thread: 'closed', body: 'x' })).toBe('thread closed is closed; start a new one');
    expect(await post.handler({ body: 'x', title: 'T', to: 'cli_agent:unknown' })).toBe('to names yourself; leave it out or name another participant');
    fs.appendFileSync(
      store.logPath,
      `${JSON.stringify({ seq: 10, eventId: 'other-board', ts: Date.now(), board: 'elsewhere', threadId: 'elsewhere', from: { kind: 'owner', id: 'owner', name: 'owner' }, kind: 'start', title: 'Elsewhere', body: 'x' })}\n`,
    );
    expect(await post.handler({ thread: 'elsewhere', body: 'x' })).toBe(
      "thread elsewhere belongs to another repository's board",
    );
    const now = Date.now();
    for (let seq = 1; seq <= 200; seq++) {
      fs.appendFileSync(
        store.logPath,
        `${JSON.stringify({ seq: 20 + seq, eventId: `busy-${seq}`, ts: now, board: 'repo', threadId: 'busy', from: { kind: 'owner', id: 'owner', name: 'owner' }, kind: seq === 1 ? 'start' : 'post', ...(seq === 1 ? { title: 'Busy' } : {}), body: 'x' })}\n`,
      );
    }
    expect(await post.handler({ thread: 'busy', body: 'x' })).toBe(
      'thread busy has 200 posts in the last hour; wait or start a new thread',
    );
    for (let seq = 1; seq <= 49; seq++) {
      fs.appendFileSync(
        store.logPath,
        `${JSON.stringify({ seq: 300 + seq, eventId: `open-${seq}`, ts: now, board: 'repo', threadId: `open-${seq}`, from: { kind: 'owner', id: 'owner', name: 'owner' }, kind: 'start', title: 'Open', body: 'x' })}\n`,
      );
    }
    expect(await post.handler({ body: 'x', title: 'Too many' })).toBe(
      'this board has 50 open threads; close one first',
    );
  });

  it('stores the raw body and wraps title and body when read', async () => {
    const { store, post, read } = make();
    const result = await post.handler({ title: 'A\nB', body: 'hello' });
    expect(result).toContain('posted seq 1');
    expect(store.readEvents()[0]?.body).toBe('hello');
    const text = await read.handler({ thread: store.readEvents()[0]?.threadId });
    expect(text).toBe(
      [
        wrapUntrusted('A B', 'Agent board thread title'),
        `[1] ${new Date(1_700_000_000_000).toISOString()} cli_agent`,
        wrapUntrusted('hello', 'Board post by cli_agent'),
        'last seq 1',
      ].join('\n'),
    );
  });

  it('pages forward after since_seq and respects the result budget', async () => {
    const { store, read } = make();
    for (let seq = 1; seq <= 4; seq++) await store.append({ threadId: 't', from: { kind: 'owner', id: 'o', name: 'owner' }, kind: seq === 1 ? 'start' : 'post', ...(seq === 1 ? { title: 'T' } : {}), body: `message ${seq}`, ts: seq });
    const forward = await read.handler({ thread: 't', since_seq: 2 });
    expect(forward).toContain('[3]');
    expect(forward).toContain('[4]');
    expect(forward).not.toContain('[1]');
    const limited = await read.handler({ thread: 't' }, { outputLimits: { resultPageChars: 220 } } as never);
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
    const page = await read.handler({ thread: 'pages' }, { outputLimits: { resultPageChars: 600 } } as never);
    expect(page).toContain('[1]');
    expect(page).toContain('posts ');
    expect(page.length).toBeLessThanOrEqual(600);
    const cut = await read.handler({ thread: 'pages', since_seq: 0 }, { outputLimits: { resultPageChars: 190 } } as never);
    expect(cut).toContain('[cut: ');
    expect(cut.length).toBeLessThanOrEqual(190);
  });

  it('stores the twenty-first wake without waking and rate-limits owner notices', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-board-wakes-'));
    roots.push(root);
    const store = new AgentBoardStore({ root, board: 'repo' });
    const now = Date.now();
    for (let seq = 1; seq <= 20; seq++) {
      fs.appendFileSync(store.logPath, `${JSON.stringify({ seq, eventId: `wake-${seq}`, ts: now, board: 'repo', threadId: 'wakes', from: { kind: 'owner', id: 'owner', name: 'owner' }, kind: seq === 1 ? 'start' : 'post', ...(seq === 1 ? { title: 'Wakes' } : {}), body: 'x', to: 'chat-1' })}\n`);
    }
    const wake = vi.fn(async () => 'should not run');
    const notifyOwner = vi.fn(async () => ({ kind: 'queued' as const }));
    const [post] = makeAgentBoardTools({ getStore: async () => store, getConfig: () => ({ agent_bus: { enabled: true } }), wake, notifyOwner });
    expect(await post!.handler({ thread: 'wakes', body: 'stored', to: 'chat-1' })).toContain('posted; not woken (wake limit for this thread)');
    expect(wake).not.toHaveBeenCalled();
    const started = await post!.handler({ title: 'Owner notice', body: 'first', to: 'owner' });
    const threadId = /\(([^)]+)\)/u.exec(String(started))?.[1];
    expect(started).toContain('owner notified');
    await post!.handler({ thread: threadId, body: 'second', to: 'owner' });
    expect(notifyOwner).toHaveBeenCalledTimes(1);
  });

  it('does not advertise tools with the bus disabled', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-board-off-'));
    roots.push(root);
    const store = new AgentBoardStore({ root, board: 'repo' });
    const [post, read] = makeAgentBoardTools({ getStore: async () => store, getConfig: () => ({ agent_bus: { enabled: false } }) });
    expect(post?.advertise?.()).toBe(false);
    expect(read?.advertise?.()).toBe(false);
  });
});
