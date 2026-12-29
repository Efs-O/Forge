import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { RemoteRequestStore, remoteDedupKey } from '../../src/remote/RemoteRequestStore';
import { ABANDONED_WINDOW_MS } from '../../src/remote/remoteStoreQueries';
import type { RemoteRequestRecord } from '../../src/remote/types';

const tempDirs: string[] = [];

async function newStore(): Promise<RemoteRequestStore> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-remote-scope-'));
  tempDirs.push(directory);
  const store = new RemoteRequestStore(path.join(directory, 'state.json'));
  await store.load();
  return store;
}

afterAll(async () => {
  for (const dir of tempDirs) await fs.rm(dir, { recursive: true, force: true });
});

let seq = 0;
function request(overrides: Partial<RemoteRequestRecord> = {}): RemoteRequestRecord {
  seq += 1;
  const id = overrides.id ?? `r${seq}`;
  const chatId = overrides.chatId ?? 'chat';
  const providerMessageId = overrides.providerMessageId ?? `m${seq}`;
  return {
    id,
    dedupKey: remoteDedupKey('fake', chatId, providerMessageId),
    channel: 'fake',
    chatId,
    providerMessageId,
    conversationId: overrides.conversationId ?? 'c1',
    text: 'hello',
    receivedAt: Date.now(),
    state: 'queued',
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe('requestHealthForConversation (AGENT_MESH_PLAN §5, P1)', () => {
  it('counts only the scoped conversation, not the global total', async () => {
    const store = await newStore();
    await store.enqueue(request({ conversationId: 'c1', state: 'unknown' }));
    await store.enqueue(request({ conversationId: 'c1', state: 'queued' }));
    await store.enqueue(request({ conversationId: 'c2', state: 'unknown' }));
    await store.enqueue(request({ conversationId: 'c2', state: 'running' }));

    expect(store.requestHealthForConversation('c1')).toEqual({
      queued: 1,
      running: 0,
      unknown: 1,
    });
    expect(store.requestHealthForConversation('c2')).toEqual({
      queued: 0,
      running: 1,
      unknown: 1,
    });
    // The global count is the sum — the scoped view is what /status shows.
    expect(store.requestHealth()).toEqual({ queued: 1, running: 1, unknown: 2 });
  });

  it('excludes records without conversation metadata (legacy / unknown-scope)', async () => {
    const store = await newStore();
    // A record with an empty conversationId is treated as unknown-scope and is
    // never attributed to a specific chat.
    await store.enqueue(request({ conversationId: '', state: 'unknown' }));
    await store.enqueue(request({ conversationId: 'c1', state: 'unknown' }));

    expect(store.requestHealthForConversation('c1').unknown).toBe(1);
    // The unscoped unknown is in the global count but in no per-chat count.
    expect(store.requestHealth().unknown).toBe(2);
    expect(store.requestHealthForConversation('c2').unknown).toBe(0);
  });

  it('keeps `unknown` as `unknown` — a reload never auto-resolves it', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-remote-scope-'));
    tempDirs.push(directory);
    const file = path.join(directory, 'state.json');
    const store = new RemoteRequestStore(file);
    await store.load();
    await store.enqueue(request({ conversationId: 'c1', state: 'unknown' }));
    // A request that was running when the process died is flipped to unknown
    // on reload; it is never flipped back to a terminal state.
    await store.enqueue(request({ conversationId: 'c1', state: 'running' }));
    const reloaded = new RemoteRequestStore(file);
    await reloaded.load();
    // The pre-existing unknown survives, and the running one became unknown.
    expect(reloaded.requestHealthForConversation('c1').unknown).toBe(2);
    expect(reloaded.requestHealthForConversation('c1').running).toBe(0);
  });

  it('returns zero for a conversation with no records', async () => {
    const store = await newStore();
    await store.enqueue(request({ conversationId: 'c1', state: 'queued' }));
    expect(store.requestHealthForConversation('nope')).toEqual({
      queued: 0,
      running: 0,
      unknown: 0,
    });
  });
});

describe('outbox ephemeral flag', () => {
  it('parses pre-existing outbox records that have no ephemeral field', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-remote-scope-'));
    tempDirs.push(directory);
    const file = path.join(directory, 'state.json');
    // Hand-written state in the exact shape an older build persisted: no flag.
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 2,
        requests: [],
        outbox: [
          {
            id: 'o1',
            requestId: 'host-o1',
            channel: 'telegram',
            chatId: 'chat',
            text: 'Forge: all models unloaded.',
            state: 'pending',
            attempts: 0,
            updatedAt: Date.now(),
          },
        ],
        bindings: [],
        cursors: {},
      }),
      'utf8',
    );
    const store = new RemoteRequestStore(file);
    await store.load();
    const [record] = store.pendingOutbox('telegram');
    expect(record).toMatchObject({ id: 'o1', state: 'pending' });
    expect('ephemeral' in record).toBe(false);
  });

  it('round-trips the ephemeral flag through persist and reload', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-remote-scope-'));
    tempDirs.push(directory);
    const file = path.join(directory, 'state.json');
    const store = new RemoteRequestStore(file);
    await store.load();
    await store.notifyOutbox('telegram', 'chat', 'Forge: all models unloaded.', {
      ephemeral: true,
    });
    await store.notifyOutbox('telegram', 'chat', 'Forge: backend restarted.');
    const reloaded = new RemoteRequestStore(file);
    await reloaded.load();
    const records = reloaded.pendingOutbox('telegram');
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ ephemeral: true });
    // The plain notification keeps its pre-flag shape: no field at all.
    expect('ephemeral' in records[1]!).toBe(false);
  });
});

describe('finish notification ephemerality', () => {
  it('marks the outbox item ephemeral only when asked', async () => {
    const store = await newStore();
    await store.enqueue(request({ id: 'seen', state: 'running' }));
    await store.enqueue(request({ id: 'done', state: 'running' }));
    await store.finish('seen', 'completed', {
      notification: 'Seen by the running turn.',
      ephemeral: true,
    });
    await store.finish('done', 'completed', { notification: 'Done.' });
    const outbox = store.pendingOutbox('fake');
    expect(outbox.find((item) => item.requestId === 'seen')?.ephemeral).toBe(true);
    expect(outbox.find((item) => item.requestId === 'done')).not.toHaveProperty('ephemeral');
  });
});

describe('pendingForChat (the /status notifications pending count)', () => {
  it("counts only this chat's undelivered replies", async () => {
    const store = await newStore();
    await store.notifyOutbox('fake', 'chat-1', 'first reply for chat 1');
    await store.notifyOutbox('fake', 'chat-1', 'second reply for chat 1');
    await store.notifyOutbox('fake', 'chat-2', 'reply for chat 2');

    expect(store.pendingForChat('fake', 'chat-1')).toBe(2);
    expect(store.pendingForChat('fake', 'chat-2')).toBe(1);
    expect(store.pendingForChat('fake', 'chat-3')).toBe(0);
    expect(store.outboxHealth().pending).toBe(3);
  });
});

describe('abandonedForChat (the /status abandoned count)', () => {
  it("counts only this chat's abandoned replies, and only inside the window", async () => {
    const store = await newStore();
    await store.notifyOutbox('fake', 'chat-1', 'first reply for chat 1');
    await store.notifyOutbox('fake', 'chat-1', 'second reply for chat 1');
    await store.notifyOutbox('fake', 'chat-2', 'reply for chat 2');
    for (const item of store.pendingOutbox('fake')) await store.markOutbox(item.id, 'abandoned');

    expect(store.abandonedForChat('fake', 'chat-1')).toBe(2);
    expect(store.abandonedForChat('fake', 'chat-2')).toBe(1);
    expect(store.abandonedForChat('fake', 'chat-3')).toBe(0);
    // Past the window the same rows are no longer counted for the chat.
    expect(store.abandonedForChat('fake', 'chat-1', Date.now() + ABANDONED_WINDOW_MS + 1)).toBe(0);
  });
});
