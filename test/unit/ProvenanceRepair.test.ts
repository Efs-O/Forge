import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArchivedSessions } from '../../src/sidebar/conversation/ArchivedSessions';
import {
  PROVENANCE_REPAIR_KEY,
  repairMissingProvenance,
  starterOf,
} from '../../src/sidebar/conversation/provenanceRepair';

const repoRoot = path.resolve(__dirname, '..', '..');

/** Every `writeFileAtomic` call the pass makes, and the bodies to make it conflict with. */
const writeSpy = vi.hoisted(() => ({ targets: [] as string[], conflictWith: new Set<string>() }));

vi.mock('../../src/util/atomicWrite', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/util/atomicWrite')>();
  return {
    ...real,
    writeFileAtomic: async (
      target: string,
      content: string | Buffer,
      options: import('../../src/util/atomicWrite').AsyncAtomicWriteOptions = {},
    ): Promise<void> => {
      writeSpy.targets.push(target);
      if (writeSpy.conflictWith.has(target)) {
        // Someone else writes it after the pass read it: the stat guard has to refuse.
        writeSpy.conflictWith.delete(target);
        fs.utimesSync(target, new Date(1_000), new Date(1_000));
      }
      return real.writeFileAtomic(target, content, options);
    },
  };
});

const CODEX_SESSION_ID = '2b8f1c0a-1111-4222-8333-1234567890ab';

/** A saved body as the archive stores it: only the four required fields, plus what the test adds. */
function savedBody(id: string, firstContent: string | null, over: Record<string, unknown> = {}) {
  return {
    id,
    title: `Lane: ${id}`,
    createdAt: 1,
    updatedAt: 2,
    messages: [{ role: 'user', content: firstContent }],
    ...over,
  };
}

const busPrompt = (label: string, brief: string) =>
  `**${label} says:**\n\n# ${brief}\n\nPlease do it.`;

function writeBody(directory: string, body: Record<string, unknown>): string {
  const file = path.join(directory, `${String(body['id'])}.json`);
  fs.writeFileSync(file, JSON.stringify(body));
  return file;
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
}

interface Harness {
  storage: string;
  openDir: string;
  historyDir: string;
  archiveDir: string;
  indexFile: string;
  indexWrites: { count: number };
  state: Record<string, unknown>;
  run: () => Promise<unknown>;
}

/** The real `ArchivedSessions` behind a counting port, so the batched index write is measured,
 *  not assumed: `put` would have rewritten the whole index once per chat. */
function harness(): Harness {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-provenance-'));
  const openDir = path.join(storage, 'open');
  const historyDir = path.join(storage, 'history');
  const archiveDir = path.join(storage, 'archive');
  for (const dir of [openDir, historyDir, archiveDir]) fs.mkdirSync(dir, { recursive: true });
  const indexFile = path.join(archiveDir, 'index.json');
  const overflow = new ArchivedSessions(storage);
  const indexWrites = { count: 0 };
  const state: Record<string, unknown> = {};
  return {
    storage,
    openDir,
    historyDir,
    archiveDir,
    indexFile,
    indexWrites,
    state,
    run: () =>
      repairMissingProvenance({
        storageDirectory: storage,
        state: {
          get: <T>(key: string): T | undefined => state[key] as T | undefined,
          update: async (key: string, value: unknown): Promise<void> => {
            state[key] = value;
          },
        },
        overflow: {
          list: (recentIds?: readonly string[]) => overflow.list(recentIds),
          writeIndexRows: async (rows) => {
            indexWrites.count += 1;
            await overflow.writeIndexRows(rows);
          },
        },
      }),
  };
}

describe('one-time provenance repair', () => {
  let root: string | undefined;

  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = undefined;
    writeSpy.targets.length = 0;
    writeSpy.conflictWith.clear();
  });

  function setup(
    bodies: Array<{ dir: 'open' | 'history' | 'archive'; body: Record<string, unknown> }>,
  ) {
    const h = harness();
    root = h.storage;
    for (const entry of bodies) {
      writeBody(
        entry.dir === 'open' ? h.openDir : entry.dir === 'history' ? h.historyDir : h.archiveDir,
        entry.body,
      );
    }
    const archiveRows = bodies
      .filter((entry) => entry.dir === 'archive')
      .map((entry) => ({
        id: String(entry.body['id']),
        title: String(entry.body['title']),
        createdAt: 1,
        updatedAt: 2,
        messageCount: 1,
        source: 'body' as const,
      }));
    fs.writeFileSync(h.indexFile, JSON.stringify(archiveRows));
    return h;
  }

  it('stamps a body whose opening message names the agent, and its index row with it', async () => {
    const h = setup([
      { dir: 'history', body: savedBody('chat-a', busPrompt('Claude', 'fix the beam')) },
      { dir: 'archive', body: savedBody('chat-c', busPrompt('Claude', 'validate the lane')) },
    ]);

    const report = await h.run();

    expect(report).toMatchObject({ bodiesStamped: 2, indexRowsStamped: 1, unknownStarter: 0 });
    const historyBody = readJson(path.join(h.historyDir, 'chat-a.json'));
    expect(historyBody['origin_agent']).toBe('claude');
    // `prompt` is what the live naming path records, and what keeps the retitle job from
    // offering the chat up again forever.
    expect(historyBody['title_source']).toBe('prompt');
    const row = readJson(h.indexFile) as unknown as Array<Record<string, unknown>>;
    expect(row.find((entry) => entry['id'] === 'chat-c')?.['origin_agent']).toBe('claude');
    expect(h.state[PROVENANCE_REPAIR_KEY]).toBe(true);
  });

  it('takes the starter from agentSender when it disagrees with the header', async () => {
    const h = setup([
      {
        dir: 'history',
        body: savedBody('chat-kind', busPrompt('Claude', 'fix the beam'), {
          messages: [
            {
              role: 'user',
              content: busPrompt('Claude', 'fix the beam'),
              // `title` is part of the sender record the live path writes.
              agentSender: { kind: 'codex', sessionId: CODEX_SESSION_ID, title: 'Codex lane' },
            },
          ],
        }),
      },
    ]);

    await h.run();

    expect(readJson(path.join(h.historyDir, 'chat-kind.json'))['origin_agent']).toBe('codex');
  });

  it('leaves a chat the owner opened exactly as it was', async () => {
    const body = savedBody('chat-owner', 'can you check the huihui hf repo please');
    const h = setup([{ dir: 'history', body }]);
    const file = path.join(h.historyDir, 'chat-owner.json');
    const before = fs.readFileSync(file, 'utf8');

    const report = await h.run();

    expect(report).toMatchObject({ bodiesStamped: 0, unknownStarter: 1, indexRowsStamped: 0 });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(h.indexWrites.count).toBe(0);
  });

  it('writes the index once for hundreds of stamped rows', async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      dir: 'archive' as const,
      body: savedBody(`chat-${String(i)}`, busPrompt('Claude', `lane ${String(i)}`)),
    }));
    const h = setup(many);

    const report = await h.run();

    expect(report).toMatchObject({ bodiesStamped: 12, indexRowsStamped: 12 });
    expect(h.indexWrites.count).toBe(1);
  });

  it('a second pass writes nothing, and keeps a name the retitle job chose', async () => {
    const h = setup([
      {
        dir: 'archive',
        body: { ...savedBody('chat-re', busPrompt('Claude', 'lane one')), title_source: 'auto' },
      },
    ]);
    await h.run();
    expect(h.indexWrites.count).toBe(1);

    // A later start: the flag short-circuits, so 800 bodies are not reread.
    expect(await h.run()).toBeUndefined();
    expect(h.indexWrites.count).toBe(1);

    // With the flag cleared (a fresh workspace, or a test of convergence), nothing is rewritten.
    delete h.state[PROVENANCE_REPAIR_KEY];
    const second = await repairMissingProvenance({
      storageDirectory: h.storage,
      state: {
        get: <T>(key: string): T | undefined => h.state[key] as T | undefined,
        update: async (): Promise<void> => undefined,
      },
      overflow: {
        list: (recentIds?: readonly string[]) => new ArchivedSessions(h.storage).list(recentIds),
        writeIndexRows: async () => {
          h.indexWrites.count += 1;
        },
      },
    });
    expect(second).toMatchObject({ bodiesStamped: 0, alreadyStamped: 1, indexRowsStamped: 0 });
    expect(h.indexWrites.count).toBe(1);
    // The retitle job's name survives: only a missing `title_source` is filled.
    expect(readJson(path.join(h.archiveDir, 'chat-re.json'))['title_source']).toBe('auto');
  });

  it('one damaged body does not stop the pass, and a rerun converges', async () => {
    const h = setup([
      { dir: 'history', body: savedBody('chat-good', busPrompt('Claude', 'lane')) },
    ]);
    fs.writeFileSync(path.join(h.historyDir, 'chat-bad.json'), '{not json');

    const first = await h.run();
    expect(first).toMatchObject({ bodiesStamped: 1, unreadable: 1 });
    expect(readJson(path.join(h.historyDir, 'chat-good.json'))['origin_agent']).toBe('claude');

    delete h.state[PROVENANCE_REPAIR_KEY];
    const again = await repairMissingProvenance({
      storageDirectory: h.storage,
      state: {
        get: <T>(key: string): T | undefined => h.state[key] as T | undefined,
        update: async (): Promise<void> => undefined,
      },
      overflow: {
        list: (recentIds?: readonly string[]) => new ArchivedSessions(h.storage).list(recentIds),
        writeIndexRows: async () => {
          h.indexWrites.count += 1;
        },
      },
    });
    expect(again).toMatchObject({ bodiesStamped: 0, alreadyStamped: 1, unreadable: 1 });
  });

  it('stamps a chat still open, so the next reload badges it', async () => {
    const h = setup([
      { dir: 'open', body: savedBody('chat-live', busPrompt('Antigravity', 'lane')) },
    ]);

    await h.run();

    expect(readJson(path.join(h.openDir, 'chat-live.json'))['origin_agent']).toBe('antigravity');
  });

  it('skips a body whose id does not match its file name', async () => {
    const h = setup([
      { dir: 'archive', body: savedBody('chat-real', busPrompt('Claude', 'lane')) },
      { dir: 'archive', body: savedBody('chat-other', busPrompt('Claude', 'lane')) },
    ]);
    // Rename one file without changing what is inside it: stamping by the file name
    // would have written the starter onto the wrong chat's row.
    fs.renameSync(
      path.join(h.archiveDir, 'chat-other.json'),
      path.join(h.archiveDir, 'chat-lost.json'),
    );

    const report = await h.run();

    expect(report).toMatchObject({ bodiesStamped: 1, mismatchedId: 1, indexRowsStamped: 1 });
    expect(readJson(path.join(h.archiveDir, 'chat-lost.json'))['origin_agent']).toBeUndefined();
    const rows = readJson(h.indexFile) as unknown as Array<Record<string, unknown>>;
    // The chat whose body was read stamps its own row, never the one the file name suggests.
    expect(rows.find((entry) => entry['id'] === 'chat-real')?.['origin_agent']).toBe('claude');
    // The store drops a body-backed row whose file is gone, and adds a row for the file it
    // found; the repair must leave that new row unstamped, since it read no body for it.
    expect(rows.find((entry) => entry['id'] === 'chat-other')).toBeUndefined();
    expect(rows.find((entry) => entry['id'] === 'chat-lost')?.['origin_agent']).toBeUndefined();
  });

  it('never takes the starter from a chat the owner opened and later linked an agent to', async () => {
    const h = setup([
      {
        dir: 'history',
        body: savedBody('chat-links', 'I opened this myself, then asked Claude a question', {
          agentLinks: {
            claude: {
              kind: 'claude',
              sessionId: CODEX_SESSION_ID,
              cwd: 'N:/repo',
              title: 'Claude lane',
              linkedAt: 3,
              lastUsedAt: 4,
              origin: 'first-inbound',
            },
          },
        }),
      },
    ]);
    const file = path.join(h.historyDir, 'chat-links.json');
    const before = fs.readFileSync(file, 'utf8');

    const report = await h.run();

    // A link says the chat talked to an agent, not who opened it, so guessing from it
    // would badge a person's own chat `Claude`.
    expect(report).toMatchObject({ bodiesStamped: 0, unknownStarter: 1 });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('keeps the name source the index row already chose instead of writing prompt', async () => {
    const h = setup([
      { dir: 'archive', body: savedBody('chat-named', busPrompt('Claude', 'lane')) },
    ]);
    // The retitle job named this chat, and the row says so while the body never did.
    fs.writeFileSync(
      h.indexFile,
      JSON.stringify([
        {
          id: 'chat-named',
          title: 'Retitled by the job',
          title_source: 'auto',
          createdAt: 1,
          updatedAt: 2,
          messageCount: 1,
          source: 'body',
        },
      ]),
    );

    await h.run();

    // Body and row must agree: a restore and re-archive rebuilds the row from the body, and
    // a body claiming `prompt` would hand a job-named chat back to the retitle job.
    expect(readJson(path.join(h.archiveDir, 'chat-named.json'))['title_source']).toBe('auto');
    const rows = readJson(h.indexFile) as unknown as Array<Record<string, unknown>>;
    expect(rows.find((entry) => entry['id'] === 'chat-named')?.['title_source']).toBe('auto');
    expect(rows.find((entry) => entry['id'] === 'chat-named')?.['origin_agent']).toBe('claude');
  });

  it('leaves a body whose only bad field is compaction for the loader, which keeps its bytes', async () => {
    const h = setup([
      {
        dir: 'history',
        body: {
          ...savedBody('chat-comp', busPrompt('Claude', 'lane')),
          compaction: { not: 'the shape' },
        },
      },
    ]);
    const file = path.join(h.historyDir, 'chat-comp.json');
    const before = fs.readFileSync(file, 'utf8');

    const report = await h.run();

    // That parse rescues the body by dropping `compaction`; writing the result back would
    // throw the compaction notes away for good.
    expect(report).toMatchObject({ bodiesStamped: 0, compactionDropped: 1 });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('defers a body another writer changed mid-pass, and does not mark the workspace done', async () => {
    const h = setup([
      { dir: 'history', body: savedBody('chat-race', busPrompt('Claude', 'lane')) },
      { dir: 'history', body: savedBody('chat-quiet', busPrompt('Claude', 'lane two')) },
    ]);
    writeSpy.conflictWith.add(path.join(h.historyDir, 'chat-race.json'));

    const report = await h.run();

    expect(report).toMatchObject({ bodiesStamped: 1, deferred: 1 });
    expect(readJson(path.join(h.historyDir, 'chat-quiet.json'))['origin_agent']).toBe('claude');
    // The body that was being written elsewhere stays unstamped, so the flag must stay
    // unset: marking the workspace done would leave that chat reading `You` forever.
    expect(readJson(path.join(h.historyDir, 'chat-race.json'))['origin_agent']).toBeUndefined();
    expect(h.state[PROVENANCE_REPAIR_KEY]).toBeUndefined();
  });

  it('writes each stamped body once, and the index once', async () => {
    const h = setup([
      { dir: 'history', body: savedBody('chat-one', busPrompt('Claude', 'lane')) },
      { dir: 'history', body: savedBody('chat-two', busPrompt('Codex', 'lane')) },
      { dir: 'archive', body: savedBody('chat-three', busPrompt('Claude', 'lane')) },
    ]);

    const report = await h.run();

    expect(report).toMatchObject({ bodiesStamped: 3, indexRowsStamped: 1 });
    const bodyWrites = writeSpy.targets.filter((target) => !target.endsWith('index.json'));
    expect(bodyWrites).toHaveLength(3);
    expect(new Set(bodyWrites).size).toBe(3);
  });

  it('a failed index write leaves the flag unset, and the next pass stamps the rows', async () => {
    const h = setup([{ dir: 'archive', body: savedBody('chat-ix', busPrompt('Claude', 'lane')) }]);
    const state = {
      get: <T>(key: string): T | undefined => h.state[key] as T | undefined,
      update: async (key: string, value: unknown): Promise<void> => {
        h.state[key] = value;
      },
    };

    await expect(
      repairMissingProvenance({
        storageDirectory: h.storage,
        state,
        overflow: {
          list: (recentIds?: readonly string[]) => new ArchivedSessions(h.storage).list(recentIds),
          writeIndexRows: async () => {
            throw new Error('disk full');
          },
        },
      }),
    ).rejects.toThrow('disk full');

    // The bodies were written, the flag was not, so the pass runs again on the next start.
    expect(h.state[PROVENANCE_REPAIR_KEY]).toBeUndefined();
    expect(readJson(path.join(h.archiveDir, 'chat-ix.json'))['origin_agent']).toBe('claude');

    const again = await h.run();

    // Already-stamped bodies still carry their patch, or the row would never be fixed.
    expect(again).toMatchObject({ bodiesStamped: 0, alreadyStamped: 1, indexRowsStamped: 1 });
    const rows = readJson(h.indexFile) as unknown as Array<Record<string, unknown>>;
    expect(rows.find((entry) => entry['id'] === 'chat-ix')?.['origin_agent']).toBe('claude');
  });

  it('the activation call site hands the pass the workspace state and patches the loaded chats', () => {
    const source = fs.readFileSync(
      path.join(repoRoot, 'src', 'vscode', 'extensionActivation.ts'),
      'utf8',
    );
    // A global flag would mark every other folder done after the first workspace was
    // repaired, and the archive is per-workspace.
    expect(source.split('state: context.workspaceState').length - 1).toBe(1);
    expect(source).toContain('applyStarterProvenance(report.loadedStamps)');
    expect(source.split('repairMissingProvenance(').length - 1).toBe(1);
  });

  it('stamps the opener id into a row whose body names the opener, and never a Telegram stamp', async () => {
    const h = setup([
      {
        dir: 'archive',
        body: savedBody('chat-opened', 'typed by hand', { opened_by: 'opener-chat' }),
      },
    ]);

    const report = await h.run();

    // The opener id needs no bus starter: the body already carries it, so only
    // the row is fixed and the body bytes stay exactly as they were.
    expect(report).toMatchObject({ bodiesStamped: 0, indexRowsStamped: 1, unknownStarter: 0 });
    const body = readJson(path.join(h.archiveDir, 'chat-opened.json'));
    expect(body['opened_by']).toBe('opener-chat');
    expect(body['origin_agent']).toBeUndefined();
    const rows = readJson(h.indexFile) as unknown as Array<Record<string, unknown>>;
    const row = rows.find((entry) => entry['id'] === 'chat-opened');
    expect(row?.['opened_by']).toBe('opener-chat');
    // Never guesses a Telegram stamp: nothing on disk says the phone started it.
    expect(row?.['origin_channel']).toBeUndefined();
  });

  it('runs once more where version 1 finished, then stamps the row once and no again', async () => {
    const h = setup([
      {
        dir: 'archive',
        body: savedBody('chat-opened', 'typed by hand', { opened_by: 'opener-chat' }),
      },
    ]);
    // Version 1's flag says this workspace is done; version 2 has work it never did.
    h.state['forge.provenanceRepair.v1'] = true;

    const report = await h.run();

    expect(report).toMatchObject({ indexRowsStamped: 1 });
    expect(PROVENANCE_REPAIR_KEY).toBe('forge.provenanceRepair.v2');
    expect(h.state[PROVENANCE_REPAIR_KEY]).toBe(true);

    // A later start: the flag short-circuits. And even with it cleared, a row
    // that already names its opener writes nothing again.
    expect(await h.run()).toBeUndefined();
    delete h.state[PROVENANCE_REPAIR_KEY];
    const again = await h.run();
    expect(again).toMatchObject({ bodiesStamped: 0, indexRowsStamped: 0 });
  });

  it('defers an opener stamp on a body another writer changed mid-pass', async () => {
    const h = setup([
      {
        dir: 'archive',
        body: savedBody('chat-opened-race', busPrompt('Claude', 'lane'), {
          opened_by: 'opener-chat',
        }),
      },
    ]);
    writeSpy.conflictWith.add(path.join(h.archiveDir, 'chat-opened-race.json'));

    const report = await h.run();

    expect(report).toMatchObject({ bodiesStamped: 0, indexRowsStamped: 0, deferred: 1 });
    const rows = readJson(h.indexFile) as unknown as Array<Record<string, unknown>>;
    expect(rows.find((entry) => entry['id'] === 'chat-opened-race')?.['opened_by']).toBeUndefined();
    // The body may still gain its stamp on the next start, so the flag stays unset.
    expect(h.state[PROVENANCE_REPAIR_KEY]).toBeUndefined();
  });

  describe('starterOf', () => {
    const msg = (content: string | null, over: Record<string, unknown> = {}) => ({
      role: 'user' as const,
      content,
      ...over,
    });

    it('reads the label out of the bus header and normalises case', () => {
      expect(starterOf([msg(busPrompt('Claude', 'lane'))])).toBe('claude');
      expect(starterOf([msg(busPrompt('codex', 'lane'))])).toBe('codex');
      expect(starterOf([msg(busPrompt('Antigravity', 'lane'))])).toBe('antigravity');
    });

    it('refuses a free-form peer name the repair cannot verify', () => {
      expect(starterOf([msg(busPrompt('miranda', 'lane'))])).toBeUndefined();
    });

    it('skips a message with no text, and stops at the first prompt that has one', () => {
      expect(starterOf([msg(null), msg(busPrompt('Claude', 'lane'))])).toBe('claude');
      expect(starterOf([msg('typed by hand'), msg(busPrompt('Claude', 'lane'))])).toBeUndefined();
    });

    it('reads the sender record of a first message that carries no text', () => {
      // An attachment-only prompt persists with `content: null` and still carries the
      // sender the bus wrote, so the sender check must not sit behind the text check.
      expect(
        starterOf([
          {
            role: 'user',
            content: null,
            agentSender: { kind: 'claude', sessionId: CODEX_SESSION_ID, title: 'Claude lane' },
          },
        ]),
      ).toBe('claude');
    });

    it('says nothing about an empty transcript', () => {
      expect(starterOf([])).toBeUndefined();
    });
  });
});
