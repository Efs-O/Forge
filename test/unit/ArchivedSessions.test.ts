import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArchivedSessions } from '../../src/sidebar/conversation/ArchivedSessions';
import {
  persistedToRuntime,
  runtimeToPersisted,
  TOOL_INTERRUPTED_RESULT,
} from '../../src/sidebar/conversation/sessionPersistence';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionSchema';

describe('ArchivedSessions', () => {
  let root: string;
  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('keeps the oldest of 41 archived chats readable by id', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const archive = new ArchivedSessions(root);
    fs.mkdirSync(archive.directory, { recursive: true });
    const rows = [];
    for (let i = 0; i < 41; i += 1) {
      const id = `chat-${i}`;
      const conversation = {
        id,
        title: id,
        createdAt: i,
        updatedAt: i,
        messages: [{ role: 'user', content: `message ${i}` }],
      };
      fs.writeFileSync(path.join(archive.directory, `${id}.json`), JSON.stringify(conversation));
      rows.push({
        id,
        title: id,
        createdAt: i,
        updatedAt: i,
        messageCount: 1,
        source: 'body' as const,
      });
    }
    fs.writeFileSync(path.join(archive.directory, 'index.json'), JSON.stringify(rows));
    expect(archive.list()).toHaveLength(41);
    expect(archive.read('chat-0')?.messages[0]?.content).toBe('message 0');
  });

  it('renames and deletes an archived body and its index row', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const archive = new ArchivedSessions(root);
    archive.put({ id: 'chat', title: 'Before', createdAt: 1, updatedAt: 1, messages: [] });
    archive.rename('chat', 'After');
    expect(archive.read('chat')?.title).toBe('After');
    archive.delete('chat');
    expect(archive.list()).toEqual([]);
    expect(fs.existsSync(path.join(root, 'archive', 'chat.json'))).toBe(false);
  });

  it('stores agent links in the index row written with a body', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const archive = new ArchivedSessions(root);
    const agentLinks = {
      claude: {
        kind: 'claude' as const,
        sessionId: '00000000-0000-4000-8000-000000000001',
        cwd: '/workspace',
        title: 'Claude session',
        linkedAt: 1,
        lastUsedAt: 2,
        origin: 'user-set' as const,
      },
    };
    archive.put({
      id: 'linked',
      title: 'Linked',
      createdAt: 1,
      updatedAt: 2,
      messages: [],
      agentLinks,
    });

    expect(archive.list()[0]?.agentLinks).toEqual(agentLinks);
  });

  it('reindexes a body left behind by a crash before its index write', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const directory = path.join(root, 'archive');
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'index.json'), '[]');
    const agentLinks = {
      copilot: {
        kind: 'copilot',
        sessionId: 'copilot-session',
        cwd: '/workspace',
        title: 'Copilot session',
        linkedAt: 1,
        lastUsedAt: 2,
        origin: 'user-set',
      },
    };
    fs.writeFileSync(
      path.join(directory, 'orphan.json'),
      JSON.stringify({
        id: 'orphan',
        title: 'Recovered body',
        createdAt: 1,
        updatedAt: 2,
        messages: [{ role: 'user', content: 'kept' }],
        agentLinks,
      }),
    );
    const archive = new ArchivedSessions(root);
    expect(archive.list().map((row) => row.id)).toEqual(['orphan']);
    expect(archive.list()[0]?.agentLinks).toEqual(agentLinks);
    expect(archive.read('orphan')?.messages[0]?.content).toBe('kept');
  });

  it('rebuilds a corrupt index from the bodies on disk instead of throwing', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const archive = new ArchivedSessions(root);
    archive.put({ id: 'kept', title: 'Kept', createdAt: 1, updatedAt: 1, messages: [] });
    const directory = path.join(root, 'archive');
    fs.writeFileSync(path.join(directory, 'index.json'), '[{"id": "kept", "tit');

    expect(archive.list().map((row) => row.id)).toEqual(['kept']);
    expect(fs.readdirSync(directory).some((name) => name.startsWith('index.json.corrupt-'))).toBe(
      true,
    );
    // The save path keeps working on the rebuilt index.
    archive.put({ id: 'next', title: 'Next', createdAt: 2, updatedAt: 2, messages: [] });
    expect(
      archive
        .list()
        .map((row) => row.id)
        .sort(),
    ).toEqual(['kept', 'next']);
  });

  it('skips an unreadable or badly named body instead of failing every list', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const directory = path.join(root, 'archive');
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'index.json'), '[]');
    fs.writeFileSync(path.join(directory, 'torn.json'), '{"id": "torn", "mess');
    const body = { title: 'Copy', createdAt: 1, updatedAt: 1, messages: [] };
    fs.writeFileSync(
      path.join(directory, 'chat (copy).json'),
      JSON.stringify({ id: 'x', ...body }),
    );
    const archive = new ArchivedSessions(root);

    expect(archive.list()).toEqual([]);
    archive.put({ id: 'chat', ...body });
    expect(archive.list().map((row) => row.id)).toEqual(['chat']);
  });

  it('backfills only matching workspaces and rebuilds deduplicated user, assistant, and tool rows', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const logs = path.join(root, 'logs');
    fs.mkdirSync(logs);
    const rows = [
      {
        type: 'session_start',
        session_id: 'from-log',
        title: 'Untitled chat',
        timestamp_ms: 10,
        workspace_path: 'C:/repo',
        model: 'm',
      },
      { role: 'user', content: 'question', timestamp_ms: 11 },
      { role: 'assistant', content: 'answer', timestamp_ms: 12 },
      { role: 'tool', content: 'tool result', timestamp_ms: 13 },
    ];
    fs.writeFileSync(
      path.join(logs, 'from-log.jsonl'),
      [...rows, ...rows.map((row) => ({ ...row, timestamp_ms: Number(row.timestamp_ms) + 100 }))]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n{"role":"assist',
    );
    fs.writeFileSync(
      path.join(logs, 'other.jsonl'),
      JSON.stringify({
        type: 'session_start',
        title: 'Other',
        timestamp_ms: 1,
        workspace_path: 'C:/elsewhere',
      }),
    );
    fs.writeFileSync(
      path.join(logs, 'current.jsonl'),
      JSON.stringify({ ...rows[0], session_id: 'current' }),
    );
    fs.writeFileSync(
      path.join(logs, 'unknown.jsonl'),
      JSON.stringify({ type: 'session_start', title: 'Unknown', timestamp_ms: 1 }),
    );
    const archive = new ArchivedSessions(path.join(root, 'storage'), 'C:/repo', logs);
    expect(archive.list(['current']).map((row) => row.id)).toEqual(['from-log']);
    const restored = archive.read('from-log');
    // Named from the first user message, not session_start's placeholder; the torn last line is skipped.
    expect(restored?.title).toBe('question');
    expect(restored?.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
    ]);
  });

  it('a permanent delete removes the log so a rebuilt index cannot bring the chat back', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const logs = path.join(root, 'logs');
    fs.mkdirSync(logs);
    const start = { type: 'session_start', timestamp_ms: 1, workspace_path: 'C:/repo' };
    fs.writeFileSync(path.join(logs, 'gone.jsonl'), JSON.stringify(start));
    const storage = path.join(root, 'storage');
    // The captures go with the chat too (BL-012): they can hold secrets. Point
    // the screenshot root inside this test's temp folder, the way the harness
    // does for a browser run, and make a capture the chat would otherwise leave.
    const shots = path.join(root, 'shots');
    const previousOverride = process.env.FORGE_SCREENSHOT_DIR;
    process.env.FORGE_SCREENSHOT_DIR = shots;
    try {
      fs.mkdirSync(path.join(shots, 'gone'), { recursive: true });
      fs.writeFileSync(path.join(shots, 'gone', '1-shot.png'), 'png');
      const archive = new ArchivedSessions(storage, 'C:/repo', logs);
      expect(archive.list().map((row) => row.id)).toEqual(['gone']);
      archive.purge('gone');
      expect(fs.existsSync(path.join(shots, 'gone'))).toBe(false);
    } finally {
      if (previousOverride === undefined) delete process.env.FORGE_SCREENSHOT_DIR;
      else process.env.FORGE_SCREENSHOT_DIR = previousOverride;
    }
    fs.rmSync(path.join(storage, 'archive', 'index.json'));
    expect(new ArchivedSessions(storage, 'C:/repo', logs).list()).toEqual([]);
    expect(fs.existsSync(path.join(logs, 'gone.jsonl'))).toBe(false);
  });

  it('does not count request_stats rows as archived messages', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const logs = path.join(root, 'logs');
    fs.mkdirSync(logs);
    const start = { type: 'session_start', timestamp_ms: 1, workspace_path: 'C:/repo' };
    const transcript = [
      { role: 'user', content: 'question' },
      { role: 'assistant', content: 'answer' },
    ];
    fs.writeFileSync(
      path.join(logs, 'with-stats.jsonl'),
      [
        start,
        transcript[0],
        { type: 'request_stats', outcome: 'ok', timestamp_ms: 2, model: 'm' },
        transcript[1],
      ]
        .map((row) => JSON.stringify(row))
        .join('\n'),
    );
    fs.writeFileSync(
      path.join(logs, 'without-stats.jsonl'),
      [start, ...transcript].map((row) => JSON.stringify(row)).join('\n'),
    );

    const rows = new ArchivedSessions(path.join(root, 'storage'), 'C:/repo', logs)
      .list()
      .sort((a, b) => a.id.localeCompare(b.id));

    expect(rows.map((row) => row.messageCount)).toEqual([2, 2]);
  });

  it('pairs tool rows for legacy and id-bearing logs before interrupted-call repair', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const logs = path.join(root, 'logs');
    fs.mkdirSync(logs);
    const start = { type: 'session_start', timestamp_ms: 1, workspace_path: 'C:/repo' };
    const assistant = (id?: string) => ({
      role: 'assistant',
      content: null,
      tool_calls: [{ ...(id ? { id } : {}), name: 'read_file', input: { path: 'a' } }],
    });
    const tool = (id?: string) => ({
      role: 'tool',
      content: 'result',
      ...(id ? { tool_call_id: id } : {}),
    });
    for (const [name, rows] of [
      ['legacy', [start, assistant(), tool()]],
      ['modern', [start, assistant('call-modern'), tool('call-modern')]],
    ] as const) {
      fs.writeFileSync(
        path.join(logs, `${name}.jsonl`),
        rows.map((row) => JSON.stringify(row)).join('\n'),
      );
    }
    const archive = new ArchivedSessions(path.join(root, 'storage'), 'C:/repo', logs);
    for (const id of ['legacy', 'modern']) {
      const stored = archive.read(id);
      expect(stored).toBeDefined();
      const runtime = persistedToRuntime(stored!);
      const calls = runtime.messages.flatMap((m) =>
        m.role === 'assistant' ? (m.tool_calls ?? []) : [],
      );
      const results = runtime.messages.filter((m) => m.role === 'tool');
      expect(calls).toHaveLength(1);
      expect(results).toHaveLength(1);
      expect(results[0]?.tool_call_id).toBe(calls[0]?.id);
      expect(results[0]?.content).not.toBe(TOOL_INTERRUPTED_RESULT);
    }
  });

  it('restores a logged chat without either prompt-head pin, so its first turn pins the current text', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const logs = path.join(root, 'logs');
    fs.mkdirSync(logs);
    fs.writeFileSync(
      path.join(logs, 'pinned.jsonl'),
      [
        { type: 'session_start', timestamp_ms: 1, workspace_path: 'C:/repo' },
        { role: 'user', content: 'start' },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n'),
    );
    const stored = new ArchivedSessions(path.join(root, 'storage'), 'C:/repo', logs).read('pinned');
    expect(stored).toBeDefined();
    const runtime = persistedToRuntime(stored!);
    expect(runtime.codingTipsPin).toBeUndefined();
    expect(runtime.forgeInstructionsPin).toBeUndefined();
  });

  it('keeps repeated user messages but collapses a full replayed legacy block', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const logs = path.join(root, 'logs');
    fs.mkdirSync(logs);
    const block = [
      { type: 'session_start', session_id: 'replay', timestamp_ms: 1, workspace_path: 'C:/repo' },
      { role: 'user', content: 'continue', timestamp_ms: 2 },
      { role: 'user', content: 'continue', timestamp_ms: 3 },
      { role: 'assistant', content: 'ok', timestamp_ms: 4 },
    ];
    const replay = block.map((row) => ({ ...row, timestamp_ms: Number(row.timestamp_ms) + 100 }));
    fs.writeFileSync(
      path.join(logs, 'replay.jsonl'),
      [...block, ...replay].map((row) => JSON.stringify(row)).join('\n'),
    );
    const archive = new ArchivedSessions(path.join(root, 'storage'), 'C:/repo', logs);
    expect(archive.read('replay')?.messages.map((m) => m.content)).toEqual([
      'continue',
      'continue',
      'ok',
    ]);
  });

  it('skips cursor-position rows replayed after the cursor', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const logs = path.join(root, 'logs');
    fs.mkdirSync(logs);
    const block = [
      {
        type: 'session_start',
        session_id: 'cursor-replay',
        timestamp_ms: 1,
        workspace_path: 'C:/repo',
      },
      { role: 'user', content: 'continue', timestamp_ms: 2 },
      { role: 'assistant', content: 'ok', timestamp_ms: 3 },
    ];
    const replay = block
      .slice(1)
      .map((row) => ({ ...row, timestamp_ms: Number(row.timestamp_ms) + 100 }));
    const rows = [...block, { type: 'cursor', written_count: 2 }, ...replay];
    fs.writeFileSync(
      path.join(logs, 'cursor-replay.jsonl'),
      rows.map((row) => JSON.stringify(row)).join('\n'),
    );
    const archive = new ArchivedSessions(path.join(root, 'storage'), 'C:/repo', logs);
    expect(archive.read('cursor-replay')?.messages.map((m) => m.content)).toEqual([
      'continue',
      'ok',
    ]);
  });

  it('a cached listing hands out copies and still sees a removed log', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const logs = path.join(root, 'logs');
    fs.mkdirSync(logs);
    const start = { type: 'session_start', timestamp_ms: 1, workspace_path: 'C:/repo' };
    fs.writeFileSync(path.join(logs, 'kept.jsonl'), JSON.stringify(start));
    fs.writeFileSync(path.join(logs, 'lost.jsonl'), JSON.stringify(start));
    const archive = new ArchivedSessions(path.join(root, 'storage'), 'C:/repo', logs);
    archive.put({ id: 'body', title: 'Body', createdAt: 1, updatedAt: 1, messages: [] });
    expect(
      archive
        .list()
        .map((row) => row.id)
        .sort(),
    ).toEqual(['body', 'kept', 'lost']);
    archive.list()[0]!.title = 'mutated by a caller';
    expect(archive.list().map((row) => row.title)).not.toContain('mutated by a caller');
    fs.rmSync(path.join(logs, 'lost.jsonl'));
    expect(
      archive
        .list()
        .map((row) => row.id)
        .sort(),
    ).toEqual(['body', 'kept']);
  });

  it('records who chose a name when a chat is renamed', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const archive = new ArchivedSessions(root);
    fs.mkdirSync(archive.directory, { recursive: true });
    const conversation = {
      id: 'chat-1',
      title: 'hello man',
      createdAt: 1,
      updatedAt: 2,
      messages: [{ role: 'user', content: 'hello' }],
    };
    fs.writeFileSync(path.join(archive.directory, 'chat-1.json'), JSON.stringify(conversation));
    fs.writeFileSync(
      path.join(archive.directory, 'index.json'),
      JSON.stringify([
        {
          id: 'chat-1',
          title: 'hello man',
          createdAt: 1,
          updatedAt: 2,
          messageCount: 1,
          source: 'body',
        },
      ]),
    );

    archive.rename('chat-1', 'Orbital salvage beam fix', 'auto');

    expect(archive.list()[0]?.title_source).toBe('auto');
    expect(archive.read('chat-1')?.title).toBe('Orbital salvage beam fix');
    // The default stays `user`: a rename from the sidebar is the owner's name.
    archive.rename('chat-1', 'My own words');
    expect(archive.list()[0]?.title_source).toBe('user');
  });

  it('carries origin_agent into the index row, the body, and an index rebuilt from bodies', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const archive = new ArchivedSessions(root);
    const conversation = {
      id: 'agent-chat',
      title: 'Split SdServerBackend.ts',
      title_source: 'prompt' as const,
      origin_agent: 'claude',
      createdAt: 1,
      updatedAt: 2,
      messages: [{ role: 'user' as const, content: 'hello' }],
    };
    archive.put(conversation);
    // The index row is what the sessions panel reads for an archived chat, so a
    // field that lived only in the body would cost an archived agent chat its
    // badge while its body still said who started it.
    expect(archive.list()[0]?.origin_agent).toBe('claude');
    expect(archive.read('agent-chat')?.origin_agent).toBe('claude');
    // An index rebuilt from the bodies on disk — the path a corrupt or missing
    // index takes — still knows who started the chat.
    fs.rmSync(path.join(archive.directory, 'index.json'));
    expect(archive.list()[0]?.origin_agent).toBe('claude');
  });

  it('keeps who started a chat through the real save path, not only a hand-built record', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const archive = new ArchivedSessions(root);
    const runtime = {
      id: 'agent-live',
      title: 'Lane: split the verifier',
      title_source: 'prompt',
      origin_agent: 'claude',
      createdAt: 1,
      updatedAt: 2,
      messages: [],
    } as unknown as ConversationRuntime;
    // The test above hand-builds the persisted object, so it proves the archive layer and
    // never asks whether the save path writes the field at all — which is the gap that let
    // `title_source` exist in the schema while no saved body ever carried it.
    const saved = runtimeToPersisted(
      { activeConversationId: runtime.id, conversations: [runtime], history: [] },
      { withHistory: false },
    ).conversations[0];
    archive.put(saved!);
    expect(archive.list()[0]?.origin_agent).toBe('claude');
    expect(archive.list()[0]?.title_source).toBe('prompt');
    expect(archive.read('agent-live')?.origin_agent).toBe('claude');
    expect(archive.read('agent-live')?.title_source).toBe('prompt');
  });

  it('keeps the Telegram stamp and the opener id through save, archive, rebuild and restore', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const archive = new ArchivedSessions(root);
    const runtime = {
      id: 'phone-live',
      title: 'Lane: fix the beam',
      origin_channel: 'telegram',
      opened_by: 'opener-chat',
      createdAt: 1,
      updatedAt: 2,
      messages: [],
    } as unknown as ConversationRuntime;
    // The ledger row: a field added to the body without the archive carry must
    // fail here, at every round trip the badge depends on.
    const saved = runtimeToPersisted(
      { activeConversationId: runtime.id, conversations: [runtime], history: [] },
      { withHistory: false },
    ).conversations[0];
    expect(saved?.origin_channel).toBe('telegram');
    expect(saved?.opened_by).toBe('opener-chat');
    archive.put(saved!);
    expect(archive.list()[0]?.origin_channel).toBe('telegram');
    expect(archive.list()[0]?.opened_by).toBe('opener-chat');
    // Restore: the row rebuilds the body, and the runtime reads the fields back.
    const restored = archive.read('phone-live');
    expect(restored?.origin_channel).toBe('telegram');
    expect(restored?.opened_by).toBe('opener-chat');
    expect(persistedToRuntime(restored!).origin_channel).toBe('telegram');
    expect(persistedToRuntime(restored!).opened_by).toBe('opener-chat');
    // A missing index rebuilt from the bodies on disk keeps both stamps too.
    fs.rmSync(path.join(archive.directory, 'index.json'));
    expect(archive.list()[0]?.origin_channel).toBe('telegram');
    expect(archive.list()[0]?.opened_by).toBe('opener-chat');
  });

  it('a rebuilt index carries the Telegram stamp across a quarantined one', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const logs = path.join(root, 'logs');
    const storage = path.join(root, 'storage');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(
      path.join(logs, 'phone.jsonl'),
      [
        JSON.stringify({ type: 'session_start', timestamp_ms: 1, workspace_path: 'N:\\repo' }),
        JSON.stringify({ role: 'user', content: 'fix the beam please', timestamp_ms: 2 }),
      ].join('\n'),
    );
    const archive = new ArchivedSessions(storage, 'N:\\repo', logs);
    fs.mkdirSync(archive.directory, { recursive: true });
    // A damaged index whose only good fields on the surviving row are the stamps:
    // a session log carries no such fact, so the carried row is the only copy.
    fs.writeFileSync(
      path.join(archive.directory, 'index.json'),
      JSON.stringify([
        {
          id: 'phone',
          title: 'My own name',
          origin_channel: 'telegram',
          opened_by: 'opener-chat',
          createdAt: 1,
          updatedAt: 2,
          messageCount: 1,
        },
        { id: 'broken', title: null, createdAt: 1, updatedAt: 2, messageCount: 1 },
      ]),
    );

    expect(archive.list().map((row) => row.id)).toEqual(['phone']);
    expect(archive.list()[0]?.origin_channel).toBe('telegram');
    expect(archive.list()[0]?.opened_by).toBe('opener-chat');
  });

  it('a rebuilt index keeps a name a person typed or the retitle job gave', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const logs = path.join(root, 'logs');
    const storage = path.join(root, 'storage');
    fs.mkdirSync(path.join(logs), { recursive: true });
    fs.writeFileSync(
      path.join(logs, 'named.jsonl'),
      [
        JSON.stringify({ type: 'session_start', timestamp_ms: 1, workspace_path: 'N:\\repo' }),
        JSON.stringify({ role: 'user', content: 'fix the beam please', timestamp_ms: 2 }),
      ].join('\n'),
    );
    const archive = new ArchivedSessions(storage, 'N:\\repo', logs);
    fs.mkdirSync(archive.directory, { recursive: true });
    // A damaged index that still holds the chosen name in its text: the array
    // parses, and one entry in it is what the schema refuses, so the good entry
    // can be carried across the rebuild.
    fs.writeFileSync(
      path.join(archive.directory, 'index.json'),
      JSON.stringify([
        {
          id: 'named',
          title: 'My own name',
          title_source: 'user',
          createdAt: 1,
          updatedAt: 2,
          messageCount: 1,
        },
        { id: 'broken', title: null, createdAt: 1, updatedAt: 2, messageCount: 1 },
      ]),
    );

    // The corrupt file is quarantined and rebuilt from the log, and the rebuild
    // carries the name over: recomputing `deriveTitle` would undo a rename the
    // owner made, and the chat would be offered to the retitle job again.
    expect(archive.list().map((row) => row.id)).toEqual(['named']);
    expect(archive.list()[0]?.title).toBe('My own name');
    expect(archive.list()[0]?.title_source).toBe('user');
  });

  it('a rebuilt index does not carry a derived name forward', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const logs = path.join(root, 'logs');
    const storage = path.join(root, 'storage');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(
      path.join(logs, 'plain.jsonl'),
      [
        JSON.stringify({ type: 'session_start', timestamp_ms: 1, workspace_path: 'N:\\repo' }),
        JSON.stringify({ role: 'user', content: 'fix the beam please', timestamp_ms: 2 }),
      ].join('\n'),
    );
    const archive = new ArchivedSessions(storage, 'N:\\repo', logs);
    fs.mkdirSync(archive.directory, { recursive: true });
    fs.writeFileSync(
      path.join(archive.directory, 'index.json'),
      JSON.stringify([
        { id: 'plain', title: 'half a sentence', createdAt: 1, updatedAt: 2, messageCount: 1 },
        { id: 'broken', title: null, createdAt: 1, updatedAt: 2, messageCount: 1 },
      ]),
    );
    expect(archive.list()[0]?.title).toContain('fix the beam');
  });

  it('a rebuilt index keeps who started a chat whose name came from its first prompt', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const logs = path.join(root, 'logs');
    const storage = path.join(root, 'storage');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(
      path.join(logs, 'agent-prompt.jsonl'),
      [
        JSON.stringify({ type: 'session_start', timestamp_ms: 1, workspace_path: 'N:\\repo' }),
        JSON.stringify({
          role: 'user',
          content: '**Claude says:**\n\nsplit the verifier',
          timestamp_ms: 2,
        }),
      ].join('\n'),
    );
    const archive = new ArchivedSessions(storage, 'N:\\repo', logs);
    fs.mkdirSync(archive.directory, { recursive: true });
    fs.writeFileSync(
      path.join(archive.directory, 'index.json'),
      JSON.stringify([
        {
          id: 'agent-prompt',
          title: 'Split the verifier',
          title_source: 'prompt',
          origin_agent: 'claude',
          createdAt: 1,
          updatedAt: 2,
          messageCount: 1,
        },
        { id: 'broken', title: null, createdAt: 1, updatedAt: 2, messageCount: 1 },
      ]),
    );

    // The provenance repair writes rows whose name source is `prompt`, and a session log
    // records nothing about who opened a chat: dropping such a row on a rebuild would lose
    // the starter for good, exactly for the population the repair exists to fix.
    expect(archive.list()[0]?.origin_agent).toBe('claude');
    expect(archive.list()[0]?.title_source).toBe('prompt');
  });

  it('a batch index write never drops provenance the stored index already had', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const archive = new ArchivedSessions(root);
    archive.put({
      id: 'chat-a',
      title: 'Lane a',
      title_source: 'auto',
      origin_agent: 'claude',
      createdAt: 1,
      updatedAt: 2,
      messages: [],
    });
    archive.put({ id: 'chat-b', title: 'Lane b', createdAt: 1, updatedAt: 2, messages: [] });

    // A second window running the same repair read the index before the first stamped it.
    // Its rows know nothing about the starter, so a blind write would undo that stamp.
    const stale = archive.list().map((row) => ({
      id: row.id,
      title: row.title,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      messageCount: row.messageCount,
      source: row.source,
    }));
    await archive.writeIndexRows(stale);

    const written = JSON.parse(
      fs.readFileSync(path.join(archive.directory, 'index.json'), 'utf8'),
    ) as Array<Record<string, unknown>>;
    expect(written.find((row) => row['id'] === 'chat-a')?.['origin_agent']).toBe('claude');
    expect(written.find((row) => row['id'] === 'chat-a')?.['title_source']).toBe('auto');
    expect(written.find((row) => row['id'] === 'chat-b')?.['origin_agent']).toBeUndefined();
  });

  it('a batch index write still removes a row it left out', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const archive = new ArchivedSessions(root);
    archive.put({ id: 'chat-a', title: 'Lane a', createdAt: 1, updatedAt: 2, messages: [] });
    archive.put({
      id: 'chat-b',
      title: 'Lane b',
      origin_agent: 'codex',
      createdAt: 1,
      updatedAt: 2,
      messages: [],
    });
    const rowA = archive.list().find((row) => row.id === 'chat-a')!;

    // Only fields merge. A row the caller dropped stays dropped, so a delete is never
    // undone by the same fold that protects a stamp.
    await archive.writeIndexRows([rowA]);
    const written = JSON.parse(
      fs.readFileSync(path.join(archive.directory, 'index.json'), 'utf8'),
    ) as Array<Record<string, unknown>>;
    expect(written.map((row) => row['id'])).toEqual(['chat-a']);
  });

  it.runIf(process.platform === 'win32')('matches a log whose drive letter is lower-cased', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-archived-'));
    const logs = path.join(root, 'logs');
    fs.mkdirSync(logs);
    fs.writeFileSync(
      path.join(logs, 'lower.jsonl'),
      JSON.stringify({ type: 'session_start', timestamp_ms: 1, workspace_path: 'n:\\repo' }),
    );
    const archive = new ArchivedSessions(path.join(root, 'storage'), 'N:\\repo', logs);
    expect(archive.list().map((row) => row.id)).toEqual(['lower']);
  });
});
