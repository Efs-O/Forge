import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, vi, beforeEach, afterEach, afterAll } from 'vitest';

/**
 * The workspace bootstrap: the session migration, the FORGE.md auto-create, and
 * — since the laptop audit's F9 — the agent note that tells a future Claude
 * Code or Codex session the agent mesh exists.
 *
 * The note is written here because this is the one place Forge is certain to
 * run in the workspace an agent will later read. These tests pin the trigger
 * itself, which is what the owner will check on the laptop: first start in a
 * new folder writes it, a second start does not write it twice, the mesh being
 * off writes nothing, and an existing file's own text survives.
 */
const logged = vi.hoisted(() => ({ lines: [] as string[] }));
/** The paths whose atomic write must throw for the duration of one test. */
const writeFailures = vi.hoisted(() => ({ paths: new Set<string>() }));

// `bootstrapWorkspace` refreshes the user-wide agent note in `os.homedir()`
// (see `src/vscode/agentUserNote.ts`), so the window under test gets a
// temporary home: the `~/.claude` and `~/.codex` files it could rewrite live in
// this folder, and the operator's own are never opened.
/* eslint-disable @typescript-eslint/no-require-imports -- vi.hoisted() runs before this file's imports are initialized, so only require() is available inside it. */
const fakeHome = vi.hoisted(() => {
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const nodeOs = require('os') as typeof import('os');
  return { dir: nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'forge-note-home-')) };
});
/* eslint-enable @typescript-eslint/no-require-imports */

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: actual, homedir: () => fakeHome.dir };
});

vi.mock('vscode', () => ({
  window: {
    showWarningMessage: vi.fn(),
    showInformationMessage: vi.fn(),
    showTextDocument: vi.fn(),
    createOutputChannel: () => ({
      appendLine: (line: string) => logged.lines.push(line),
      show: () => {},
      dispose: () => {},
    }),
  },
  workspace: { openTextDocument: vi.fn(), workspaceFolders: undefined },
  commands: { registerCommand: vi.fn() },
  Uri: { file: (p: string) => ({ fsPath: p }) },
}));
vi.mock('../../src/llm/ForgeInstructionsLoader', () => ({
  // The test workspace root is the only root; the real discovery also asks the
  // git extension, which this mock host does not have.
  discoverWorkspaceRepositoryRoots: async (root: string) => [root],
  ensureForgeInstructionsFile: vi.fn(() => ({ status: 'exists', path: 'FORGE.md' })),
}));
vi.mock('../../src/agentMesh/bus/agentMcpRegistration', () => ({
  reconcileAgentMcpRegistrations: vi.fn(),
}));
/**
 * A write that fails on any platform: `writeFileAtomicSync` is wrapped so one
 * named path can throw, which is the same answer a read-only file or a locked
 * share gives everywhere. `fs.chmodSync(file, 0o444)` would not do it — an
 * atomic rename over a read-only file succeeds on Linux and macOS, so a test
 * that leans on the file mode passes here and goes red on CI there.
 */
vi.mock('../../src/util/atomicWrite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/util/atomicWrite')>();
  return {
    ...actual,
    writeFileAtomicSync: (...args: Parameters<typeof actual.writeFileAtomicSync>): void => {
      if (writeFailures.paths.has(args[0])) {
        throw new Error(`EACCES: permission denied, rename '${args[0]}'`);
      }
      actual.writeFileAtomicSync(...args);
    },
  };
});

const { bootstrapWorkspace } = await import('../../src/vscode/workspaceBootstrap');
const { reconcileAgentMcpRegistrations } =
  await import('../../src/agentMesh/bus/agentMcpRegistration');
const { NOTE_INSTALLED_MARKER, NOTE_HASH_MARKER, hashAgentMeshNote } =
  await import('../../src/vscode/agentMeshNoteSetup');
const { readNoteFiles, noteFilesRegistryPath } =
  await import('../../src/agentMesh/bus/agentNoteRemoval');
const { countAgentMeshSections, buildAgentMeshNote, AGENT_NOTE_START, AGENT_NOTE_END } =
  await import('../../src/agentMesh/bus/agentMeshNote');
const { USER_NOTE_COMMAND } = await import('../../src/vscode/agentUserNote');
const { SESSION_KEY_V1 } = await import('../../src/sidebar/conversation/sessionTypes');
const vscodeMock = await import('vscode');
// The five command ids `package.json` contributes, read from the modules that
// register them so this file cannot drift from what the extension really offers.
const { DESKTOP_CONNECT_COMMAND, DESKTOP_CHECK_COMMAND } =
  await import('../../src/vscode/desktopConnect');
const { DESKTOP_REFRESH_COMMAND } = await import('../../src/vscode/desktopRefreshService');
const { DESKTOP_SHARE_COMMAND, DESKTOP_STOP_SHARING_COMMAND } =
  await import('../../src/vscode/desktopShare');

const MARKER = 'forge.migrated.sessions.v2';
const meshOn = { agent_bus: { enabled: true }, control_server: { enabled: true, port: 8799 } };
const meshOff = { agent_bus: { enabled: false } };
// The fifth argument is the live-config getter the desktop-bridge commands read;
// the note and the migration below still take the `config` value above.
const getMeshOn = () => meshOn as never;
const getMeshOff = () => meshOff as never;
const infoMock = () =>
  vscodeMock.window.showInformationMessage as unknown as ReturnType<typeof vi.fn>;
const warnMock = () => vscodeMock.window.showWarningMessage as unknown as ReturnType<typeof vi.fn>;

/** The note as it now reads, and a section from an older build, so a refresh in
 *  these tests replaces real bytes instead of reporting an `unchanged`. */
const currentNote = buildAgentMeshNote();
const staleNote = `${AGENT_NOTE_START}\nthe note an older build wrote: STALE-STATE\n${AGENT_NOTE_END}`;

function fakeContext(failMigrationMarker = false) {
  const workspace = new Map<string, unknown>();
  return {
    workspace,
    context: {
      globalState: {
        get: vi.fn((key: string) => (key === SESSION_KEY_V1 ? { tabs: [] } : undefined)),
        update: vi.fn(),
      },
      workspaceState: {
        get: (key: string) => workspace.get(key),
        update: async (key: string, value: unknown) => {
          if (failMigrationMarker && key === MARKER) throw new Error('disk full');
          workspace.set(key, value);
        },
      },
      subscriptions: [] as { dispose(): void }[],
    } as never,
  };
}

let scratch: string;
beforeEach(() => {
  vi.clearAllMocks();
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-note-'));
});
afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});
// The fake home the user-wide note refreshes: the temp guard wants nothing left
// behind in `os.tmpdir()` when this file finishes.
afterAll(() =>
  fs.rmSync(fakeHome.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
);

function read(name: string): string {
  return fs.readFileSync(path.join(scratch, name), 'utf8');
}

/** The handler `bootstrapWorkspace` registered for one palette command id, so a
 *  test can run the command the way the user does instead of reaching into the
 *  module that registers it. */
function commandHandler(id: string): (() => Promise<void>) | undefined {
  const register = vscodeMock.commands.registerCommand as unknown as ReturnType<typeof vi.fn>;
  return register.mock.calls.find((call) => call[0] === id)?.[1] as
    | (() => Promise<void>)
    | undefined;
}

describe('bootstrapWorkspace session migration', () => {
  it('retires the import without copying or changing the global session', async () => {
    const { workspace, context } = fakeContext();
    await bootstrapWorkspace(context, '', meshOn as never, 'config.yaml', getMeshOn);
    expect(workspace.has(SESSION_KEY_V1)).toBe(false);
    expect(workspace.get(MARKER)).toBe(true);
    expect((context as { globalState: { get: unknown } }).globalState.get).not.toHaveBeenCalled();
    expect(
      (context as { globalState: { update: unknown } }).globalState.update,
    ).not.toHaveBeenCalled();
  });

  it('leaves both sessions untouched if marking retirement fails', async () => {
    const { workspace, context } = fakeContext(true);
    const localSession = { conversations: [{ id: 'keep-this-chat' }] };
    workspace.set(SESSION_KEY_V1, localSession);
    await expect(
      bootstrapWorkspace(context, '', meshOn as never, 'config.yaml', getMeshOn),
    ).rejects.toThrow('disk full');
    expect(workspace.has(MARKER)).toBe(false);
    expect(workspace.get(SESSION_KEY_V1)).toBe(localSession);
  });

  it('preserves existing local sessions across repeated activations', async () => {
    const { workspace, context } = fakeContext();
    const localSession = { conversations: [{ id: 'local-chat' }] };
    workspace.set(SESSION_KEY_V1, localSession);
    await bootstrapWorkspace(context, '', meshOn as never, 'config.yaml', getMeshOn);
    await bootstrapWorkspace(context, '', meshOn as never, 'config.yaml', getMeshOn);
    expect(workspace.get(SESSION_KEY_V1)).toBe(localSession);
  });
});

describe('the agent note on workspace bootstrap', () => {
  /**
   * A start no longer writes a first note. The AI setup agent asks the owner
   * first (`AI_SETUP.md` question 13) and writes the block itself when they say
   * yes; `Forge: Set Up Agent Note`, tested below, is the way back for someone
   * who said no. So a fresh folder gains nothing from activation — and a folder
   * whose note the owner deleted keeps it deleted.
   */
  it('a first start creates no note and says nothing about one', async () => {
    const { workspace, context } = fakeContext();
    await bootstrapWorkspace(
      context,
      scratch,
      meshOn as never,
      'C:/Users/x/config.yaml',
      getMeshOn,
    );

    expect(fs.existsSync(path.join(scratch, 'AGENTS.md'))).toBe(false);
    expect(fs.existsSync(path.join(scratch, 'CLAUDE.md'))).toBe(false);
    expect(workspace.get(NOTE_INSTALLED_MARKER)).toBeUndefined();
    expect(
      infoMock()
        .mock.calls.map((call) => String(call[0]))
        .some((message) => message.includes('agent note')),
    ).toBe(false);
  });

  /**
   * The note stopped being automatic; the rest of the mesh may not stop with it.
   * Nothing here holds a marked section — no workspace file, no user-wide file —
   * and the skills, the MCP registration and the bus client (`ensureBus`, in
   * `AgentBus.test.ts`) all still land.
   */
  it('the mesh still installs its skills and MCP registration with no note anywhere', async () => {
    const { context } = fakeContext();
    // The real extension folder, so `installCliSkills` has `resources/` to read:
    // a context with none reports nothing, which is the guard, not the feature.
    (context as { extensionPath: string }).extensionPath = path.resolve(__dirname, '..', '..');
    await bootstrapWorkspace(
      context,
      scratch,
      meshOn as never,
      'C:/Users/x/config.yaml',
      getMeshOn,
    );

    expect(fs.existsSync(path.join(scratch, 'AGENTS.md'))).toBe(false);
    expect(reconcileAgentMcpRegistrations).toHaveBeenCalled();
    for (const skill of [
      'forge-agent-bus',
      'forge-board',
      'forge-feature-pipeline',
      'forge-local-agents',
      'hf-download',
    ]) {
      for (const home of ['.claude', '.agents']) {
        expect(fs.existsSync(path.join(fakeHome.dir, home, 'skills', skill, 'SKILL.md'))).toBe(
          true,
        );
      }
    }
  });

  it('a start refreshes a section Forge wrote and keeps the owner text byte for byte', async () => {
    const own = '# My project\nBuild with npm run ci.\nDo not touch main.\n';
    fs.writeFileSync(path.join(scratch, 'AGENTS.md'), `${own}\n${staleNote}\n`);
    const { workspace, context } = fakeContext();
    workspace.set(NOTE_INSTALLED_MARKER, true); // Forge wrote it in an earlier session
    workspace.set(NOTE_HASH_MARKER, 'the hash of the note it wrote');
    await bootstrapWorkspace(context, scratch, meshOn as never, 'config.yaml', getMeshOn);
    expect(read('AGENTS.md')).toBe(`${own}\n${currentNote}\n`);
    expect(workspace.get(NOTE_INSTALLED_MARKER)).toBe(true);
    // The hash now matches what the note says, so the next start has nothing to do.
    expect(workspace.get(NOTE_HASH_MARKER)).toBe(hashAgentMeshNote(currentNote));
    // A refresh never creates the file the other agent reads.
    expect(fs.existsSync(path.join(scratch, 'CLAUDE.md'))).toBe(false);
    // And it never interrupts the owner: the long note becoming the short one is
    // something Forge was already told to do, so no popup.
    expect(infoMock()).not.toHaveBeenCalled();
    expect(warnMock()).not.toHaveBeenCalled();
  });

  it('a start does not re-add a section the owner deleted, nor create either file', async () => {
    const deleted = 'Keep your own rules here.\n\nDeploy with `npm run ship`.\n';
    fs.writeFileSync(path.join(scratch, 'AGENTS.md'), deleted);
    const { workspace, context } = fakeContext();
    workspace.set(NOTE_INSTALLED_MARKER, true);
    workspace.set(NOTE_HASH_MARKER, 'the hash of the note it wrote');
    await bootstrapWorkspace(context, scratch, meshOn as never, 'config.yaml', getMeshOn);
    expect(read('AGENTS.md')).toBe(deleted);
    expect(fs.existsSync(path.join(scratch, 'CLAUDE.md'))).toBe(false);
  });

  it('the second start of a refreshed workspace writes nothing', async () => {
    fs.writeFileSync(path.join(scratch, 'AGENTS.md'), `${staleNote}\n`);
    const first = fakeContext();
    first.workspace.set(NOTE_INSTALLED_MARKER, true);
    first.workspace.set(NOTE_HASH_MARKER, 'the hash of the note it wrote');
    await bootstrapWorkspace(first.context, scratch, meshOn as never, 'config.yaml', getMeshOn);
    const written = read('AGENTS.md');
    // The same persisted workspaceState, which is what a window reload keeps.
    const second = fakeContext();
    second.workspace.set(NOTE_INSTALLED_MARKER, true);
    second.workspace.set(NOTE_HASH_MARKER, hashAgentMeshNote(currentNote));
    vi.clearAllMocks();
    await bootstrapWorkspace(second.context, scratch, meshOn as never, 'config.yaml', getMeshOn);
    expect(read('AGENTS.md')).toBe(written);
    expect(infoMock()).not.toHaveBeenCalled();
  });

  /**
   * A section whose markers cannot be paired is the owner's to repair, so the
   * run that gives up on it may not store the hash: the hash is Forge's answer
   * to "nothing left to do", and storing it here would leave the repaired file
   * holding the old long note forever.
   */
  it('a torn section is logged by name, keeps the hash unstored, and is refreshed once repaired', async () => {
    const torn = `own\n\n${AGENT_NOTE_START}\nleftover text to the end\n`;
    fs.writeFileSync(path.join(scratch, 'AGENTS.md'), torn);
    const { workspace, context } = fakeContext();
    workspace.set(NOTE_INSTALLED_MARKER, true);
    workspace.set(NOTE_HASH_MARKER, 'the hash of the note it wrote');
    await bootstrapWorkspace(context, scratch, meshOn as never, 'config.yaml', getMeshOn);
    // Nothing was written, and the workspace is not marked done.
    expect(read('AGENTS.md')).toBe(torn);
    expect(workspace.get(NOTE_HASH_MARKER)).toBe('the hash of the note it wrote');
    // The log names the file and the reason, so the owner can find what to fix.
    expect(
      logged.lines.some(
        (line) =>
          line.includes(path.join(scratch, 'AGENTS.md')) &&
          line.includes('start marker with no end marker'),
      ),
    ).toBe(true);
    // The owner repairs the markers, and the next start replaces the old note.
    fs.writeFileSync(path.join(scratch, 'AGENTS.md'), `own\n\n${staleNote}\n`);
    await bootstrapWorkspace(context, scratch, meshOn as never, 'config.yaml', getMeshOn);
    expect(read('AGENTS.md')).toBe(`own\n\n${currentNote}\n`);
    expect(workspace.get(NOTE_HASH_MARKER)).toBe(hashAgentMeshNote(currentNote));
  });

  /**
   * The ordinary skips are decisions, not unfinished work: a file with no marked
   * section (the owner deleted it) and a file holding only the `@AGENTS.md`
   * import both leave nothing to retry, so this run may remember the hash.
   */
  it('stores the hash when every skip is an ordinary one', async () => {
    fs.writeFileSync(path.join(scratch, 'AGENTS.md'), 'My own rules, no note here.\n');
    fs.writeFileSync(path.join(scratch, 'CLAUDE.md'), '@AGENTS.md\n');
    const { workspace, context } = fakeContext();
    workspace.set(NOTE_INSTALLED_MARKER, true);
    workspace.set(NOTE_HASH_MARKER, 'the hash of the note it wrote');
    await bootstrapWorkspace(context, scratch, meshOn as never, 'config.yaml', getMeshOn);
    expect(read('AGENTS.md')).toBe('My own rules, no note here.\n');
    expect(read('CLAUDE.md')).toBe('@AGENTS.md\n');
    expect(workspace.get(NOTE_HASH_MARKER)).toBe(hashAgentMeshNote(currentNote));
  });

  /**
   * The one way a workspace note gets written now, so the command has to do what
   * the activation path used to: create both files, and add the section beside
   * text the owner wrote without touching it.
   */
  it('Forge: Set Up Agent Note writes the note when the user asks for it', async () => {
    const own = '# My project\nBuild with npm run ci.\n';
    fs.writeFileSync(path.join(scratch, 'AGENTS.md'), own);
    const { context } = fakeContext();
    await bootstrapWorkspace(context, scratch, meshOn as never, 'config.yaml', getMeshOn);
    const handler = commandHandler('forge.agentMesh.installNote');
    expect(handler).toBeTypeOf('function');
    // The command asks VS Code which folder it is in, like any palette command.
    const workspaceFolders = vscodeMock.workspace as unknown as { workspaceFolders: unknown };
    const saved = workspaceFolders.workspaceFolders;
    workspaceFolders.workspaceFolders = [{ uri: { fsPath: scratch } }];
    try {
      await handler?.();
    } finally {
      workspaceFolders.workspaceFolders = saved;
    }
    expect(read('AGENTS.md')).toBe(`${own}\n${currentNote}\n`);
    // No `CLAUDE.md` here: the workspace has none, so the command creates it as
    // the `@AGENTS.md` import rather than repeating the section twice.
    expect(read('CLAUDE.md')).toBe('@AGENTS.md\n');
  });

  /**
   * The palette command follows the one rule a start follows: a file it could
   * not write because its markers are torn leaves the workspace unmarked, even
   * though another file in the same run succeeded.
   */
  it('Forge: Set Up Agent Note does not mark the workspace done over a torn file', async () => {
    const torn = `own\n\n${AGENT_NOTE_START}\nleftover text to the end\n`;
    fs.writeFileSync(path.join(scratch, 'AGENTS.md'), torn);
    const { workspace, context } = fakeContext();
    workspace.set(NOTE_INSTALLED_MARKER, true);
    workspace.set(NOTE_HASH_MARKER, 'the hash of the note it wrote');
    await bootstrapWorkspace(context, scratch, meshOn as never, 'config.yaml', getMeshOn);
    const handler = commandHandler('forge.agentMesh.installNote');
    const workspaceFolders = vscodeMock.workspace as unknown as { workspaceFolders: unknown };
    const saved = workspaceFolders.workspaceFolders;
    workspaceFolders.workspaceFolders = [{ uri: { fsPath: scratch } }];
    try {
      await handler?.();
    } finally {
      workspaceFolders.workspaceFolders = saved;
    }
    // The torn file is untouched, and the missing one is still created ...
    expect(read('AGENTS.md')).toBe(torn);
    expect(read('CLAUDE.md')).toBe('@AGENTS.md\n');
    // ... but the hash stays where it was, so the next start looks again.
    expect(workspace.get(NOTE_HASH_MARKER)).toBe('the hash of the note it wrote');
  });

  it('writes nothing when the mesh is off', async () => {
    const { workspace, context } = fakeContext();
    await bootstrapWorkspace(context, scratch, meshOff as never, 'config.yaml', getMeshOff);
    expect(fs.existsSync(path.join(scratch, 'AGENTS.md'))).toBe(false);
    expect(workspace.get(NOTE_INSTALLED_MARKER)).toBeUndefined();
  });

  it('mesh off removes the note Forge wrote and leaves the rest byte-identical', async () => {
    fs.writeFileSync(path.join(scratch, 'AGENTS.md'), `own\n\n${staleNote}\n`);
    // One context for both runs: a window reload keeps the same workspaceState,
    // which is what "once" has to mean here.
    const { workspace, context } = fakeContext();
    workspace.set(NOTE_INSTALLED_MARKER, true); // Forge wrote it in an earlier session
    workspace.set(NOTE_HASH_MARKER, 'the hash of the note it wrote');
    await bootstrapWorkspace(context, scratch, meshOff as never, 'config.yaml', getMeshOff);
    expect(read('AGENTS.md')).toBe('own\n');
    // Both markers go: a later mesh-on start does not go looking for a section
    // that is gone, and nothing re-adds it by itself.
    expect(workspace.get(NOTE_INSTALLED_MARKER)).toBeUndefined();
    expect(workspace.get(NOTE_HASH_MARKER)).toBeUndefined();
    expect(infoMock().mock.calls.map((call) => String(call[0]))).toEqual([
      'Forge removed its agent note from AGENTS.md because the agent mesh is off (agent_bus: { enabled: false }).',
    ]);
    // Nothing left to remove, so the next start says nothing more.
    await bootstrapWorkspace(context, scratch, meshOff as never, 'config.yaml', getMeshOff);
    expect(infoMock()).toHaveBeenCalledTimes(1);
    expect(read('AGENTS.md')).toBe('own\n');
  });

  it('a mesh-on start records the file its refresh replaced', async () => {
    fs.writeFileSync(path.join(scratch, 'AGENTS.md'), `own\n\n${staleNote}\n`);
    const { workspace, context } = fakeContext();
    workspace.set(NOTE_INSTALLED_MARKER, true);
    workspace.set(NOTE_HASH_MARKER, 'the hash of the note it wrote');
    await bootstrapWorkspace(
      context,
      scratch,
      meshOn as never,
      'C:/Users/x/config.yaml',
      getMeshOn,
    );
    // Which files Forge wrote, so a mesh-off start or an uninstall can find them
    // again — under the fake home, never the operator's own `~/.forge`.
    expect(readNoteFiles(noteFilesRegistryPath(fakeHome.dir))).toEqual(
      expect.arrayContaining([{ path: path.resolve(scratch, 'AGENTS.md'), created: false }]),
    );
  });

  it('refreshes the user-wide note where its markers already are, and creates nothing elsewhere', async () => {
    const claudeMd = path.join(fakeHome.dir, '.claude', 'CLAUDE.md');
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, `My own rules.\n\n${staleNote}\n`);
    const { context } = fakeContext();
    await bootstrapWorkspace(
      context,
      scratch,
      meshOn as never,
      'C:/Users/x/config.yaml',
      getMeshOn,
    );
    const content = fs.readFileSync(claudeMd, 'utf8');
    expect(content.startsWith('My own rules.\n')).toBe(true);
    // The user-wide copy carries the same bytes as every other copy, and never
    // the stale text the older build left between the markers.
    expect(content).toContain(currentNote.trimEnd());
    expect(content).not.toContain('STALE-STATE');
    // Codex's user file is not created by a start: only the command writes a
    // home folder, so an owner who never ran it stays untouched.
    expect(fs.existsSync(path.join(fakeHome.dir, '.codex', 'AGENTS.md'))).toBe(false);
    // Antigravity's is a guest twice over: a start never creates the file, and
    // it never creates `~/.gemini/config/` (or `~/.gemini/`) to put it in.
    expect(fs.existsSync(path.join(fakeHome.dir, '.gemini'))).toBe(false);
  });

  it('refreshes an Antigravity user note that already holds a marked section', async () => {
    // The one case where a start may write here: the owner ran the command on a
    // machine that has Antigravity, so `~/.gemini/config/` is theirs and the
    // section inside it is Forge's to update.
    const geminiMd = path.join(fakeHome.dir, '.gemini', 'config', 'GEMINI.md');
    fs.mkdirSync(path.dirname(geminiMd), { recursive: true });
    fs.writeFileSync(geminiMd, `My Antigravity rules.\n\n${staleNote}\n`);
    const { context } = fakeContext();
    await bootstrapWorkspace(
      context,
      scratch,
      meshOn as never,
      'C:/Users/x/config.yaml',
      getMeshOn,
    );
    const content = fs.readFileSync(geminiMd, 'utf8');
    expect(content.startsWith('My Antigravity rules.\n')).toBe(true);
    expect(content).toContain(currentNote.trimEnd());
    expect(content).not.toContain('STALE-STATE');
    expect(countAgentMeshSections(content)).toBe(1);
  });

  /**
   * A torn section in the owner's own files is left byte for byte as it is, and
   * named in the log exactly as a workspace one is: the bytes are the owner's to
   * repair, and a `skipped` count would not say which file or why.
   */
  it('logs a torn user-wide note by path and reason', async () => {
    const claudeMd = path.join(fakeHome.dir, '.claude', 'CLAUDE.md');
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    const torn = `My own rules.\n\n${AGENT_NOTE_START}\nleftover text to the end\n`;
    fs.writeFileSync(claudeMd, torn);
    const { context } = fakeContext();
    await bootstrapWorkspace(context, scratch, meshOn as never, 'config.yaml', getMeshOn);
    expect(fs.readFileSync(claudeMd, 'utf8')).toBe(torn);
    expect(
      logged.lines.some(
        (line) =>
          line.includes(`user agent note: ${claudeMd}`) &&
          line.includes('start marker with no end marker'),
      ),
    ).toBe(true);
  });

  it('a failed write is reported and leaves the workspace retryable', async () => {
    // A marked section whose write fails: the read succeeds, the write throws,
    // and the hash must stay where it was — otherwise the next start would
    // compare matching hashes and never try again, leaving the stale note
    // forever. That silent staleness is the F9 problem this phase exists to fix.
    // The failure is injected, not made with `chmod`: see the mock above.
    const agents = path.join(scratch, 'AGENTS.md');
    fs.writeFileSync(agents, `own\n\n${staleNote}\n`);
    writeFailures.paths.add(agents);
    const { workspace, context } = fakeContext();
    workspace.set(NOTE_INSTALLED_MARKER, true);
    workspace.set(NOTE_HASH_MARKER, 'the hash of the note it wrote');
    try {
      await bootstrapWorkspace(context, scratch, meshOn as never, 'config.yaml', getMeshOn);
      expect(workspace.get(NOTE_HASH_MARKER)).toBe('the hash of the note it wrote');
      const warnings = warnMock().mock.calls.map((call) => String(call[0]));
      expect(
        warnings.some(
          (message) =>
            message.includes('could not write the agent note') && message.includes('AGENTS.md'),
        ),
      ).toBe(true);
      expect(warnings.some((message) => message.includes('Forge: Set Up Agent Note'))).toBe(true);
      // The file still holds the old section: Forge did not half-write it.
      expect(read('AGENTS.md')).toBe(`own\n\n${staleNote}\n`);
      // The reason reaches the log by path, so a locked file is not read as a
      // missing folder.
      expect(
        logged.lines.some(
          (line) => line.includes(agents) && line.includes('EACCES: permission denied'),
        ),
      ).toBe(true);
      // And it is retryable: the same start, once the write works again, lands.
      writeFailures.paths.delete(agents);
      await bootstrapWorkspace(context, scratch, meshOn as never, 'config.yaml', getMeshOn);
      expect(read('AGENTS.md')).toBe(`own\n\n${currentNote}\n`);
      expect(workspace.get(NOTE_HASH_MARKER)).toBe(hashAgentMeshNote(currentNote));
    } finally {
      writeFailures.paths.delete(agents);
    }
  });
});

describe('the desktop bridge on workspace bootstrap', () => {
  /** The five ids package.json contributes with no `when`, so a window with no
   *  folder open lists them in its palette. They have to be registered above
   *  `bootstrapWorkspace`'s no-folder return: none of the five needs a folder —
   *  they read the machine-scoped config and its path, run the Tailscale CLI and
   *  make HTTP requests — so registering them after the return means the palette
   *  shows commands that fail with "command not found". Reverting the fix is
   *  moving the register calls back behind that return: this test then
   *  sees an empty list, which is that bug. The keeping-up notice stays behind
   *  the return on purpose — it is not a command, and in a folderless window it
   *  would dial the desktop at activation with nobody having asked it to.
   */
  it('registers all five desktop commands in a window with no folder', async () => {
    const desktopIds = [
      DESKTOP_CONNECT_COMMAND,
      DESKTOP_SHARE_COMMAND,
      DESKTOP_STOP_SHARING_COMMAND,
      DESKTOP_CHECK_COMMAND,
      DESKTOP_REFRESH_COMMAND,
    ];
    const { workspace, context } = fakeContext();
    await bootstrapWorkspace(context, '', meshOn as never, 'C:/Users/x/config.yaml', getMeshOn);
    const registered = (
      vscodeMock.commands.registerCommand as unknown as ReturnType<typeof vi.fn>
    ).mock.calls
      .map((call) => String(call[0]))
      .filter((id) => desktopIds.includes(id));
    // Each exactly once: a window reloads and re-activates, and `bootstrapWorkspace`
    // is called again, so a second `registerCommand` of the same id is the
    // duplicate VS Code complains about.
    expect(registered.sort()).toEqual(desktopIds.slice().sort());
    // And the no-folder return still short-circuits everything after it: the
    // session migration ran, the agent note did not.
    expect(workspace.get(MARKER)).toBe(true);
    expect(workspace.get(NOTE_INSTALLED_MARKER)).toBeUndefined();
    expect(fs.existsSync(path.join(scratch, 'AGENTS.md'))).toBe(false);
    expect(reconcileAgentMcpRegistrations).toHaveBeenCalledWith(
      fakeHome.dir,
      expect.stringContaining(path.join('agent-bus', 'forge-mesh-mcp.mjs')),
      true,
      expect.any(Object),
    );
    await bootstrapWorkspace(context, '', meshOff as never, 'C:/Users/x/config.yaml', getMeshOff);
    expect(reconcileAgentMcpRegistrations).toHaveBeenLastCalledWith(
      fakeHome.dir,
      expect.stringContaining(path.join('agent-bus', 'forge-mesh-mcp.mjs')),
      false,
      expect.any(Object),
    );
  });
});

describe('the user-note command a window with no folder still offers', () => {
  /**
   * `Forge: Add Agent Note to My User Files` run for real, against the fake
   * home this file already redirects `os.homedir()` to. The point is the toast:
   * a machine with no `~/.gemini/config/` — which is every machine that has
   * Gemini CLI but not Antigravity — is the ordinary case, so the command
   * finishes with an information message naming the skipped path, not a warning.
   */
  it('reports a skipped Antigravity install as information, not a warning', async () => {
    // Start from the state this test is about: a home with no `~/.gemini/` at
    // all. The shared fake home still holds what the tests above wrote there.
    for (const name of ['.claude', '.codex', '.gemini']) {
      fs.rmSync(path.join(fakeHome.dir, name), {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 200,
      });
    }
    const { context } = fakeContext();
    await bootstrapWorkspace(context, '', meshOn as never, 'C:/Users/x/config.yaml', getMeshOn);
    const handler = (
      vscodeMock.commands.registerCommand as unknown as ReturnType<typeof vi.fn>
    ).mock.calls.find((call) => String(call[0]) === USER_NOTE_COMMAND)?.[1] as () => Promise<void>;
    const infoBefore = infoMock().mock.calls.length;
    const warnBefore = warnMock().mock.calls.length;
    await handler();
    expect(warnMock().mock.calls.length).toBe(warnBefore);
    expect(infoMock().mock.calls.length).toBe(infoBefore + 1);
    const message = String(infoMock().mock.calls.at(-1)?.[0]);
    expect(message).toContain('skipped: Antigravity not installed');
    expect(message).toContain(path.join(fakeHome.dir, '.gemini', 'config', 'GEMINI.md'));
    // Nothing was created under `~/.gemini/`, and the two files Forge may
    // create really were written — under the fake home, never the operator's.
    expect(fs.existsSync(path.join(fakeHome.dir, '.gemini'))).toBe(false);
    const claudeMd = fs.readFileSync(path.join(fakeHome.dir, '.claude', 'CLAUDE.md'), 'utf8');
    expect(countAgentMeshSections(claudeMd)).toBe(1);
  });
});
