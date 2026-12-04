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

const { bootstrapWorkspace } = await import('../../src/vscode/workspaceBootstrap');
const { reconcileAgentMcpRegistrations } =
  await import('../../src/agentMesh/bus/agentMcpRegistration');
const { NOTE_INSTALLED_MARKER, NOTE_HASH_MARKER } =
  await import('../../src/vscode/agentMeshNoteSetup');
const { readNoteFiles, noteFilesRegistryPath } =
  await import('../../src/agentMesh/bus/agentNoteRemoval');
const { countAgentMeshSections, buildAgentMeshNote } =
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
const openDocMock = () =>
  vscodeMock.workspace.openTextDocument as unknown as ReturnType<typeof vi.fn>;
const showDocMock = () => vscodeMock.window.showTextDocument as unknown as ReturnType<typeof vi.fn>;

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
  it('writes it into a new folder on the first start, and says what it allows', async () => {
    const { workspace, context } = fakeContext();
    await bootstrapWorkspace(
      context,
      scratch,
      meshOn as never,
      'C:/Users/x/config.yaml',
      getMeshOn,
    );

    const content = read('AGENTS.md');
    expect(countAgentMeshSections(content)).toBe(1);
    expect(content).toContain('.forge/agent-bus');
    expect(workspace.get(NOTE_INSTALLED_MARKER)).toBe(true);
    expect(
      infoMock()
        .mock.calls.map((call) => String(call[0]))
        .some((message: string) => message.includes('message, steer and stop Forge chats')),
    ).toBe(true);
  });

  /**
   * The popup must not hold activation open. This toast goes to a window that
   * may have nobody in front of it, and by the time `bootstrapWorkspace` runs
   * the control server has already bound its port and published `endpoint.json`
   * — while the sidebar provider the control server and the job tools read is
   * handed over only after this function returns. Activation parked on an
   * undismissed toast made that window answer every `forge.sh` call with
   * "Cannot read properties of undefined (reading 'getHostFacade')" until
   * somebody clicked it: an unattended window was an unusable window through
   * the mesh. Revert the fix — await the popup — and this test times out, which
   * is the stall itself, and the note is still written by then.
   */
  it('finishes activation while the agent-note popup is still open', async () => {
    const { workspace, context } = fakeContext();
    let click: ((value: string | undefined) => void) | undefined;
    infoMock().mockImplementationOnce(
      () =>
        new Promise<string | undefined>((resolve) => {
          click = resolve;
        }),
    );
    await bootstrapWorkspace(context, scratch, meshOn as never, 'config.yaml', getMeshOn);
    // Activation returned, the note and its marker are on disk, and the popup
    // is still waiting: nothing dismissed it, and nothing was waiting on it.
    expect(typeof click).toBe('function');
    expect(read('AGENTS.md')).toContain('.forge/agent-bus');
    expect(workspace.get(NOTE_INSTALLED_MARKER)).toBe(true);
    expect(openDocMock()).not.toHaveBeenCalled();
    // The button still works: clicking it later opens the file it is about.
    click?.('Open the file');
    await vi.waitFor(() => expect(openDocMock()).toHaveBeenCalled());
    expect(openDocMock().mock.calls[0]?.[0]).toMatchObject({
      fsPath: path.join(scratch, 'AGENTS.md'),
    });
    expect(showDocMock()).toHaveBeenCalled();
  });

  /** A follow-up nobody awaits has to report its own failures: by the time the
   *  open fails the toast is gone, so a failure that only reached the log would
   *  never be seen by the person it is about. */
  it('reports a failed "Open the file" instead of swallowing it', async () => {
    const { context } = fakeContext();
    infoMock().mockImplementationOnce(
      async (_message: string, action?: string) => action, // as if it were clicked
    );
    openDocMock().mockImplementationOnce(async () => {
      throw new Error('no such file');
    });
    await bootstrapWorkspace(context, scratch, meshOn as never, 'config.yaml', getMeshOn);
    await vi.waitFor(() =>
      expect(
        warnMock()
          .mock.calls.map((call) => String(call[0]))
          .some((message: string) => message.includes('could not open it')),
      ).toBe(true),
    );
    expect(
      warnMock()
        .mock.calls.map((call) => String(call[0]))
        .at(-1),
    ).toContain('no such file');
    expect(logged.lines.some((line) => line.includes('could not open the written note'))).toBe(
      true,
    );
  });

  it('does not write it again on the next start of the same workspace', async () => {
    const first = fakeContext();
    await bootstrapWorkspace(first.context, scratch, meshOn as never, 'config.yaml', getMeshOn);
    const written = read('AGENTS.md');
    // The same persisted workspaceState, which is what a window reload keeps.
    const second = fakeContext();
    second.workspace.set(NOTE_INSTALLED_MARKER, true);
    vi.clearAllMocks();
    await bootstrapWorkspace(second.context, scratch, meshOn as never, 'config.yaml', getMeshOn);
    expect(read('AGENTS.md')).toBe(written);
    expect(infoMock()).not.toHaveBeenCalled();
  });

  it('adds the section beside text the user wrote, leaving that text alone', async () => {
    const own = '# My project\nBuild with npm run ci.\nDo not touch main.\n';
    fs.writeFileSync(path.join(scratch, 'AGENTS.md'), own);
    const { context } = fakeContext();
    await bootstrapWorkspace(context, scratch, meshOn as never, 'config.yaml', getMeshOn);
    const content = read('AGENTS.md');
    expect(content.startsWith(own)).toBe(true);
    expect(countAgentMeshSections(content)).toBe(1);
  });

  it('writes into both files when the workspace has both', async () => {
    fs.writeFileSync(path.join(scratch, 'AGENTS.md'), 'own\n');
    fs.writeFileSync(path.join(scratch, 'CLAUDE.md'), 'own2\n');
    const { context } = fakeContext();
    await bootstrapWorkspace(context, scratch, meshOn as never, 'config.yaml', getMeshOn);
    expect(countAgentMeshSections(read('AGENTS.md'))).toBe(1);
    expect(countAgentMeshSections(read('CLAUDE.md'))).toBe(1);
  });

  it('writes nothing when the mesh is off', async () => {
    const { workspace, context } = fakeContext();
    await bootstrapWorkspace(context, scratch, meshOff as never, 'config.yaml', getMeshOff);
    expect(fs.existsSync(path.join(scratch, 'AGENTS.md'))).toBe(false);
    expect(workspace.get(NOTE_INSTALLED_MARKER)).toBeUndefined();
  });

  it('mesh off removes the note Forge wrote and leaves the rest byte-identical', async () => {
    fs.writeFileSync(
      path.join(scratch, 'AGENTS.md'),
      `own\n\n${buildAgentMeshNote({
        busDir: '/bus',
        configPath: 'config.yaml',
        meshState: 'off',
      })}\n`,
    );
    // One context for both runs: a window reload keeps the same workspaceState,
    // which is what "once" has to mean here.
    const { workspace, context } = fakeContext();
    workspace.set(NOTE_INSTALLED_MARKER, true); // Forge wrote it in an earlier session
    workspace.set(NOTE_HASH_MARKER, 'the hash of the note it wrote');
    await bootstrapWorkspace(context, scratch, meshOff as never, 'config.yaml', getMeshOff);
    expect(read('AGENTS.md')).toBe('own\n');
    // Both markers go: the next mesh-on start installs again rather than reading
    // this removal as the owner's own deletion and leaving it out forever.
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

  it('mesh on records the files it wrote', async () => {
    const { context } = fakeContext();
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
      expect.arrayContaining([
        { path: path.resolve(scratch, 'AGENTS.md'), created: true },
        { path: path.resolve(scratch, 'CLAUDE.md'), created: true },
      ]),
    );
  });

  it('refreshes the user-wide note where its markers already are, and creates nothing elsewhere', async () => {
    const claudeMd = path.join(fakeHome.dir, '.claude', 'CLAUDE.md');
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(
      claudeMd,
      `My own rules.\n\n${buildAgentMeshNote({
        busDir: '/bus',
        configPath: 'config.yaml',
        meshState: 'STALE-STATE',
      })}\n`,
    );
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
    // The user-wide copy, not the workspace note: its own fixed wording, and
    // never the stale text the older build left between the markers.
    expect(content).toContain("this is the user-wide copy; each workspace's own note");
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
    fs.writeFileSync(
      geminiMd,
      `My Antigravity rules.\n\n${buildAgentMeshNote({
        busDir: '/bus',
        configPath: 'config.yaml',
        meshState: 'STALE-STATE',
      })}\n`,
    );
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
    expect(content).toContain("this is the user-wide copy; each workspace's own note");
    expect(content).not.toContain('STALE-STATE');
    expect(countAgentMeshSections(content)).toBe(1);
  });

  it('a failed write is reported and leaves the workspace retryable', async () => {
    // A root that is not on disk: the read says "absent", every write fails,
    // and the marker must not be set — otherwise the note would never be tried
    // again on any later start, and a silently missing note is exactly the F9
    // problem this phase exists to fix.
    const missingRoot = path.join(scratch, 'not-on-disk');
    const { workspace, context } = fakeContext();
    await bootstrapWorkspace(context, missingRoot, meshOn as never, 'config.yaml', getMeshOn);
    expect(workspace.get(NOTE_INSTALLED_MARKER)).toBeUndefined();
    expect(warnMock()).toHaveBeenCalledTimes(1);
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
