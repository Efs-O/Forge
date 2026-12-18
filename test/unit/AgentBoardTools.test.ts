import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentBoardStore } from '../../src/agentMesh/board/agentBoardStore';
import { resetAgentBoardSizeWarningForTests } from '../../src/agentMesh/board/agentBoardPost';
import { makeAgentBoardTools } from '../../src/tools/agentBoardTools';
import { wrapUntrusted } from '../../src/tools/untrustedText';
import {
  deliverGuardedBoardWake,
  postToAgentBoard,
} from '../../src/agentMesh/board/agentBoardPost';
import { readPage, renderWaitPage } from '../../src/agentMesh/board/agentBoardRead';
import { testConfig } from '../support/configFixture';
import type { ToolHandlerContext } from '../../src/tools/ToolRegistry';

const roots: string[] = [];
function boardConfig(enabled: boolean) {
  return testConfig({
    agent_bus: {
      enabled,
      claude_cli: 'claude',
      codex_cli: 'codex',
      copilot_cli: 'copilot',
      copilot_model: 'default',
      antigravity_cli: 'agy',
      antigravity_ide_store: 'antigravity',
    },
  });
}
function make() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-board-tools-'));
  roots.push(root);
  const store = new AgentBoardStore({ root, board: 'repo', now: () => 1_700_000_000_000 });
  const tools = makeAgentBoardTools({
    getStore: async () => store,
    getConfig: () => boardConfig(true),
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
    expect(await post.handler({ title: 'T', body: 'x', to: 'poster' }, caller)).toBe(
      'to names yourself; leave it out or name another participant',
    );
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
    expect(typeof limited === 'string' ? limited.length : limited.text.length).toBeLessThanOrEqual(
      220,
    );
  });

  it('pins the exact skipped-range line, forward cursor, cut marker and footer', async () => {
    const { store } = make();
    const author = { kind: 'owner' as const, id: 'owner', name: 'owner' };
    for (let seq = 1; seq <= 4; seq++)
      await store.append({
        threadId: 'literal',
        from: author,
        kind: seq === 1 ? 'start' : 'post',
        ...(seq === 1 ? { title: 'Title' } : {}),
        body: `body ${seq}`,
        ts: seq,
      });
    const defaultPage = readPage(store.readThread('literal')!.events, undefined, 230);
    expect(defaultPage).toBe(
      [
        '[1] 1970-01-01T00:00:00.001Z owner',
        wrapUntrusted('body 1', 'Board post by owner'),
        'posts 2-4 not shown; read them with since_seq:1',
        'last seq 4',
      ].join('\n'),
    );
    const forwardRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-board-forward-'));
    roots.push(forwardRoot);
    const forwardStore = new AgentBoardStore({ root: forwardRoot, board: 'repo' });
    await forwardStore.append({
      threadId: 'long',
      from: author,
      kind: 'start',
      title: 'Long',
      body: 'x'.repeat(160),
      ts: 1,
    });
    await forwardStore.append({
      threadId: 'long',
      from: author,
      kind: 'post',
      body: 'y'.repeat(160),
      ts: 2,
    });
    const forward = readPage(forwardStore.readThread('long')!.events, 0, 220);
    expect(forward).toBe(
      [
        '[1] 1970-01-01T00:00:00.001Z owner',
        wrapUntrusted(
          `${'x'.repeat(31)}[cut: 129 more characters; read this post alone with since_seq:0]`,
          'Board post by owner',
        ),
        'more after seq 1',
        'last seq 2',
      ].join('\n'),
    );
    expect(forward.length).toBeLessThanOrEqual(220);
    expect(forward.split('\n').at(-1)).toBe('last seq 2');
    expect(forward.split('\n').at(-2)).toBe('more after seq 1');
  });

  it('keeps a cut opening post and its marker inside a 220-character page', async () => {
    const { store } = make();
    await store.append({
      threadId: 'cut',
      from: { kind: 'owner', id: 'owner', name: 'owner' },
      kind: 'start',
      title: 'Cut',
      body: 'x'.repeat(300),
      ts: 1,
    });
    const page = readPage(store.readThread('cut')!.events, undefined, 220);
    expect(page).toBe(
      [
        '[1] 1970-01-01T00:00:00.001Z owner',
        '<UNTRUSTED_CONTENT>\nBoard post by owner\n' +
          'x'.repeat(48) +
          '[cut: 252 more characters; read this post alone with since_seq:0]\n</UNTRUSTED_CONTENT>',
        'last seq 1',
      ].join('\n'),
    );
    expect(page.length).toBeLessThanOrEqual(220);
  });

  it('preserves the skipped range hint with a cut opening post', async () => {
    const { store } = make();
    for (let seq = 1; seq <= 4; seq++)
      await store.append({
        threadId: 'hint',
        from: { kind: 'owner', id: 'owner', name: 'owner' },
        kind: seq === 1 ? 'start' : 'post',
        ...(seq === 1 ? { title: 'Hint' } : {}),
        body: seq === 1 ? 'x'.repeat(300) : `body ${seq}`,
        ts: seq,
      });
    const page = readPage(store.readThread('hint')!.events, undefined, 260);
    expect(page).toBe(
      [
        '[1] 1970-01-01T00:00:00.001Z owner',
        '<UNTRUSTED_CONTENT>\nBoard post by owner\n' +
          'x'.repeat(40) +
          '[cut: 260 more characters; read this post alone with since_seq:0]\n</UNTRUSTED_CONTENT>',
        'posts 2-4 not shown; read them with since_seq:1',
        'last seq 4',
      ].join('\n'),
    );
    expect(page.length).toBeLessThanOrEqual(260);
  });

  it('reserves the wider forward cursor and never hides the next post silently', async () => {
    const { store } = make();
    await store.append({
      threadId: 'forward-boundary',
      from: { kind: 'owner', id: 'owner', name: 'owner' },
      kind: 'start',
      title: 'Forward',
      body: 'x'.repeat(200),
      ts: 10,
    });
    await store.append({
      threadId: 'forward-boundary',
      from: { kind: 'owner', id: 'owner', name: 'owner' },
      kind: 'post',
      body: 'y',
      ts: 11,
    });
    const events = store.readThread('forward-boundary')!.events.map((event) => ({
      ...event,
      seq: event.seq + 9,
    }));
    const page = readPage(events, 9, 220, 11);
    expect(page).toBe(
      [
        '[10] 1970-01-01T00:00:00.010Z owner',
        '<UNTRUSTED_CONTENT>\nBoard post by owner\n' +
          'x'.repeat(28) +
          '[cut: 172 more characters; read this post alone with since_seq:9]\n</UNTRUSTED_CONTENT>',
        'more after seq 10',
        'last seq 11',
      ].join('\n'),
    );
    expect(page.length).toBeLessThanOrEqual(220);
    expect(page).toContain('more after seq 10');
    expect(page).not.toContain('[11]');
  });

  it('renders wait events with thread titles and preserves the close event', async () => {
    const { store } = make();
    await store.append({
      threadId: 'wait-thread',
      from: { kind: 'cli_agent', id: 'claude:session', name: 'claude' },
      kind: 'start',
      title: 'New <UNTRUSTED_CONTENT> title',
      body: 'reply',
      ts: 1,
    });
    await store.append({
      threadId: 'wait-thread',
      from: { kind: 'cli_agent', id: 'claude:session', name: 'claude' },
      kind: 'close',
      ts: 2,
    });
    const thread = store.readThread('wait-thread')!;
    const page = renderWaitPage(thread.events, new Map([[thread.id, thread]]), 24_000);
    expect(page).toBe(
      [
        'thread wait-thread <UNTRUSTED_CONTENT>\nAgent board thread title\nNew [marker removed] title\n</UNTRUSTED_CONTENT>',
        '[1] 1970-01-01T00:00:00.001Z claude',
        '<UNTRUSTED_CONTENT>\nBoard post by claude\nreply\n</UNTRUSTED_CONTENT>',
        '[2] 1970-01-01T00:00:00.002Z claude closed the thread',
        'last seq 2',
      ].join('\n'),
    );
    expect(page).toContain('closed the thread');
  });

  it('sets an over-budget wait cursor to the last event shown', async () => {
    const { store } = make();
    const threads = [];
    for (let seq = 1; seq <= 3; seq++) {
      const event = await store.append({
        threadId: `wait-${seq}`,
        from: { kind: 'cli_agent', id: `agent-${seq}`, name: `agent-${seq}` },
        kind: 'start',
        title: `Title ${seq}`,
        body: 'x'.repeat(120),
        ts: seq,
      });
      threads.push(store.readThread(event.threadId)!);
    }
    const page = renderWaitPage(
      store.readEvents(),
      new Map(threads.map((thread) => [thread.id, thread])),
      430,
    );
    expect(page).toContain('more after seq 1');
    expect(page.split('\n').at(-1)).toBe('last seq 1');
    expect(page.length).toBeLessThanOrEqual(430);
  });

  it('serializes the twentieth wake so only one concurrent post wakes', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-board-race-'));
    roots.push(root);
    const now = 1_700_000_000_000;
    const store = new AgentBoardStore({ root, board: 'repo', now: () => now });
    await store.append({
      threadId: 'race',
      from: { kind: 'owner', id: 'owner', name: 'owner' },
      kind: 'start',
      title: 'Race',
      body: 'start',
      ts: now,
    });
    for (let i = 1; i <= 19; i++)
      await store.append({
        threadId: 'race',
        from: { kind: 'owner', id: 'owner', name: 'owner' },
        kind: 'post',
        body: 'prior',
        to: `chat-${i}`,
        ts: now,
      });
    const wake = vi.fn<(target: string, text: string) => Promise<string>>(async () => 'woken');
    const [first, second] = await Promise.all(
      ['a', 'b'].map((id) =>
        postToAgentBoard(
          store,
          {
            thread: 'race',
            body: id,
            to: 'target-chat',
            from: { kind: 'forge_chat', id, name: id },
          },
          { wake },
        ),
      ),
    );
    expect(
      [first, second].filter((result) => result.ok && result.wake.trim() === 'woken'),
    ).toHaveLength(1);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(
      store.readThread('race')?.events.filter((event) => event.to === 'target-chat'),
    ).toHaveLength(2);
  });

  it('pins the guarded chat wake refusals and CLI non-push notice', async () => {
    const guards = {
      isClosed: (id: string) => id === 'closed',
      isHeld: (id: string) => id === 'open',
      deliver: vi.fn(async () => {}),
    };
    expect(await deliverGuardedBoardWake('closed', 'x', guards)).toBe(
      'chat closed is closed; not woken',
    );
    expect(await deliverGuardedBoardWake('missing', 'x', guards)).toBe(
      'chat missing is not open in any window; not woken',
    );
    expect(await deliverGuardedBoardWake('open', 'x', guards)).toBe('woken');
    const { store } = make();
    const result = await postToAgentBoard(store, {
      title: 'CLI target',
      body: 'x',
      to: 'codex:session',
      from: { kind: 'forge_chat', id: 'sender', name: 'Sender' },
    });
    expect(result.ok && result.wake).toBe(
      ' codex is not pushed; it sees this with forge.sh board wait',
    );
  });

  it('distinguishes an owner notice without a notifier from a rate limit', async () => {
    const { store } = make();
    const result = await postToAgentBoard(store, {
      title: 'Owner notice',
      body: 'x',
      to: 'owner',
      from: { kind: 'forge_chat', id: 'sender', name: 'Sender' },
    });
    expect(result.ok && result.wake).toBe(' owner not notified (no notifier)');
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
    expect(typeof page === 'string' ? page.length : page.text.length).toBeLessThanOrEqual(600);
    const cut = await read.handler({ thread: 'pages', since_seq: 0 }, {
      outputLimits: { resultPageChars: 280 },
    } as never);
    expect(cut).toContain('more after seq 1');
    expect(typeof cut === 'string' ? cut.length : cut.text.length).toBeLessThanOrEqual(280);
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
    const wake = vi.fn<
      (target: string, text: string, context: ToolHandlerContext | undefined) => Promise<string>
    >(async () => 'should not run');
    const notifyOwner = vi.fn(async () => ({ kind: 'queued' as const }));
    const [post] = makeAgentBoardTools({
      getStore: async () => store,
      getConfig: () => boardConfig(true),
      wake,
      notifyOwner,
    });
    expect(
      await post!.handler({ thread: 'wakes', body: 'stored', to: 'chat-A' }, {
        conversationId: 'sender',
      } as never),
    ).toBe(
      `posted seq 21 in "${wrapUntrusted('Wakes', 'Agent board thread title')}" (wakes) posted; not woken (wake limit for this thread)`,
    );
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

  it('wakes CLI targets via wakeCli and enforces the 20-wake thread limit on CLI targets', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-board-cli-tool-'));
    roots.push(root);
    const store = new AgentBoardStore({ root, board: 'repo' });
    const wakeCli = vi.fn(async () => 'waking claude in background…');
    const [post] = makeAgentBoardTools({
      getStore: async () => store,
      getConfig: () => boardConfig(true),
      wakeCli: () => wakeCli,
    });
    const started = await post!.handler({ title: 'CLI wake', body: 'ping', to: 'claude:c-1' }, {
      conversationId: 'chat-1',
    } as never);
    expect(started).toContain('waking claude in background…');
    expect(wakeCli).toHaveBeenCalledWith(
      'claude',
      'c-1',
      expect.stringContaining('ping'),
      1,
      expect.any(String),
      'CLI wake',
    );
    const threadId = /\(([^)]+)\)/u.exec(String(started))?.[1];
    expect(threadId).toBeDefined();
    for (let i = 2; i <= 20; i++) {
      await post!.handler({ thread: threadId, body: `m-${i}`, to: 'claude:c-1' }, {
        conversationId: 'chat-1',
      } as never);
    }
    expect(wakeCli).toHaveBeenCalledTimes(20);
    const limited = await post!.handler({ thread: threadId, body: 'm-21', to: 'claude:c-1' }, {
      conversationId: 'chat-1',
    } as never);
    expect(limited).toContain('posted; not woken (wake limit for this thread)');
    expect(wakeCli).toHaveBeenCalledTimes(20);
  });

  it('uses the live chat title in the exact wake text', async () => {
    const { store } = make();
    const wake = vi.fn<
      (target: string, text: string, context: ToolHandlerContext | undefined) => Promise<string>
    >(async () => 'woken');
    const [tool] = makeAgentBoardTools({
      getStore: async () => store,
      getConfig: () => boardConfig(true),
      getChatTitle: () => 'Research chat',
      wake,
    });
    const result = await tool!.handler({ title: 'Topic', body: 'hello', to: 'target-chat' }, {
      conversationId: 'sender-id',
    } as never);
    const threadId = store.readThreads()[0]!.id;
    expect(result).toBe(
      `posted seq 1 in "${wrapUntrusted('Topic', 'Agent board thread title')}" (${threadId}) woken`,
    );
    expect(wake.mock.calls[0]?.[1]).toBe(
      `New post in board thread "${wrapUntrusted('Topic', 'Agent board thread title')}" (${threadId}) from Research chat. Read it with board_read (load_tool_group agents first if it is not loaded).`,
    );
  });

  it('warns once after the configured file-size threshold using the owner notifier', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-board-size-'));
    roots.push(root);
    const store = new AgentBoardStore({ root, board: 'repo', sizeWarningBytes: 1 });
    const notifyOwner = vi.fn(async () => ({ kind: 'queued' as const }));
    const [post] = makeAgentBoardTools({
      getStore: async () => store,
      getConfig: () => boardConfig(true),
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
      getConfig: () => boardConfig(false),
    });
    expect(post?.advertise?.()).toBe(false);
    expect(read?.advertise?.()).toBe(false);
  });
});
