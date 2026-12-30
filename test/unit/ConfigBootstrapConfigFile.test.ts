/**
 * What this covers: a `forge.configFile` that points at nothing used to be
 * invisible. `resolveExplicitConfigPath` returns null for a missing path, so
 * `findConfigPath` fell through to the workspace config — or to setup mode —
 * with no message, and a setting left on the wrong machine sat unused for a
 * whole session with nothing on screen saying why the config was not the one
 * the owner expected. `bootstrapConfig` now names the setting, the value it was
 * given, and what it is using instead.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackendStatusBar } from '../../src/vscode/BackendStatusBar';
import { GLOBAL_CONFIG_TRUST } from '../../src/config/workspaceConfigTrustRecord';
import * as vscode from 'vscode';
import {
  bootstrapAndStart,
  bootstrapConfig,
  type ConfigBootstrap,
} from '../../src/vscode/configBootstrap';
import type { PendingTrust } from '../../src/config/workspaceConfigTrust';
import type { WorkspaceConfigTrust } from '../../src/vscode/workspaceConfigTrustPrompt';

/** Held-back items are not offered in these tests, so the modal never runs. */
const noTrust = {
  trust: GLOBAL_CONFIG_TRUST,
  reloadRequests: () => ({ dispose() {} }),
  offer: () => Promise.resolve(false),
};

const mocks = vi.hoisted(() => ({
  /** The `forge.configFile` setting, read at call time so a test can change it. */
  configFile: undefined as string | undefined,
  /** The same array object the mock hands out, so pushing here is visible. */
  workspaceFolders: [] as Array<{ uri: { fsPath: string } }>,
  warnings: [] as string[],
  /** Every command `bootstrapConfig` registered itself, recorded so a test can
   *  prove the one its own error message names is really there. */
  registered: [] as Array<{ id: string; run: () => unknown }>,
  /** Stands in for `runPolicyMigration`, so the handler can be invoked without
   *  touching a real policy file or the ACL check the migration asks first. */
  runMigration: vi.fn(() => ({
    movedKeys: ['permissions'],
    alreadyInPolicy: [],
    engines: [],
    model_hosts: [],
    policyPath: '/tmp/policy.yaml',
    backupPath: '/tmp/config.yaml.pre-policy-20261102-235500',
    policyWritten: true,
  })),
  information: vi.fn(async (_message: string) => undefined),
  /** What `vscode.extensions.getExtension('Efsoo.forge-llm')` reports: undefined
   *  means "not a real host", which is what every other test here wants. */
  extension: undefined as { packageJSON: { version: string }; extensionPath: string } | undefined,
  enterSetupMode: vi.fn(),
  /** Every file watcher the code under test created, and its change listeners. */
  changeListeners: [] as Array<(uri: { fsPath: string }) => void>,
}));

vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: () => ({ get: () => mocks.configFile }),
    workspaceFolders: mocks.workspaceFolders,
    createFileSystemWatcher: () => {
      const owned: Array<(uri: { fsPath: string }) => void> = [];
      const listen = (listener: (uri: { fsPath: string }) => void) => {
        owned.push(listener);
        mocks.changeListeners.push(listener);
        return { dispose: () => undefined };
      };
      return {
        onDidChange: listen,
        onDidCreate: listen,
        onDidDelete: () => ({ dispose: () => undefined }),
        dispose: () => {
          for (const listener of owned.splice(0)) {
            const at = mocks.changeListeners.indexOf(listener);
            if (at >= 0) mocks.changeListeners.splice(at, 1);
          }
        },
      };
    },
  },
  Disposable: class {
    constructor(private readonly fn: () => void) {}
    dispose(): void {
      this.fn();
    }
    static from(...items: Array<{ dispose(): void }>) {
      return new this(() => {
        for (const item of items) item.dispose();
      });
    }
  },
  RelativePattern: class {
    constructor(
      public readonly base: string,
      public readonly pattern: string,
    ) {}
  },
  window: {
    createOutputChannel: () => ({
      appendLine: () => undefined,
      clear: () => undefined,
      show: () => undefined,
      dispose: () => undefined,
    }),
    showWarningMessage: (...args: unknown[]) => {
      mocks.warnings.push(args.map((arg) => String(arg)).join(' '));
      return Promise.resolve(undefined);
    },
    showErrorMessage: vi.fn(),
    showInformationMessage: mocks.information,
    registerWebviewViewProvider: vi.fn(() => ({ dispose: vi.fn() })),
  },
  commands: {
    executeCommand: vi.fn(async (_loaded: ConfigBootstrap) => undefined),
    registerCommand: (id: string, run: () => unknown) => {
      mocks.registered.push({ id, run });
      return { dispose: () => undefined };
    },
  },
  extensions: {
    getExtension: () => mocks.extension,
  },
}));

// SetupMode registers a webview provider and a command, neither of which this
// mock has; the point here is that activation stopped and setup mode was offered.
vi.mock('../../src/sidebar/SetupMode', () => ({ enterSetupMode: mocks.enterSetupMode }));

// The recovery command's one dependency. Mocked so a test can invoke the
// handler and see WHICH file it was told to migrate, without a real
// `~/.forge/policy.yaml` or a Windows ACL probe behind it.
vi.mock('../../src/config/policyMigration', () => ({
  runPolicyMigration: mocks.runMigration,
}));

const tempDirs: string[] = [];
const VALID_CONFIG = `active_model: m
models:
  - name: m
    provider: ollama
    endpoint: http://127.0.0.1:11434
`;

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** A policy path inside a temp dir, with no file there: the real ~/.forge is never read. */
function absentPolicy(): string {
  return path.join(mkTempDir('forge-bootstrap-policy-'), 'policy.yaml');
}

function fakeContext(): { subscriptions: Array<{ dispose(): void }> } {
  return { subscriptions: [] };
}

function statusBar(): BackendStatusBar {
  return { setNoConfig: vi.fn() } as unknown as BackendStatusBar;
}

/** A workspace whose `.forge/config.yaml` is real, as the fallback lookup expects. */
function workspaceWithConfig(): string {
  const root = mkTempDir('forge-bootstrap-ws-');
  fs.mkdirSync(path.join(root, '.forge'));
  fs.writeFileSync(path.join(root, '.forge', 'config.yaml'), VALID_CONFIG, 'utf8');
  mocks.workspaceFolders.push({ uri: { fsPath: root } });
  return root;
}

describe('a forge.configFile that points at nothing', () => {
  beforeEach(() => {
    mocks.configFile = undefined;
    mocks.warnings.length = 0;
    mocks.workspaceFolders.length = 0;
    mocks.extension = undefined;
    mocks.enterSetupMode.mockClear();
    mocks.registered.length = 0;
    mocks.runMigration.mockClear();
    mocks.information.mockClear();
  });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('says so, and names setup mode as what it is using instead', () => {
    const missing = path.join(mkTempDir('forge-bootstrap-setting-'), 'config.yaml');
    mocks.configFile = missing;

    const bootstrapped = bootstrapConfig(
      fakeContext() as unknown as Parameters<typeof bootstrapConfig>[0],
      statusBar(),
      mkTempDir('forge-bootstrap-storage-'),
      noTrust,
      absentPolicy(),
    );

    expect(bootstrapped).toBeUndefined();
    expect(mocks.enterSetupMode).toHaveBeenCalled();
    expect(mocks.warnings).toHaveLength(1);
    expect(mocks.warnings[0]).toContain(`forge.configFile is "${missing}"`);
    expect(mocks.warnings[0]).toContain('not a config.yaml or a folder holding one');
    expect(mocks.warnings[0]).toContain('Using setup mode instead.');
  });

  /**
   * The 2026-10-27 08:04 failure: the config was valid for the build on disk
   * (0.17.87, which had the fix), but the window that tried to load it had
   * started on 0.17.86 the night before and was never reloaded. A load failure
   * in that state has to say which of the two it is, or the user goes looking
   * for a config error that was never there.
   */
  it('says to reload the window when it runs an older build than the installed one', () => {
    const extensionsDir = mkTempDir('forge-bootstrap-extensions-');
    fs.mkdirSync(path.join(extensionsDir, 'efsoo.forge-llm-0.17.86'));
    fs.mkdirSync(path.join(extensionsDir, 'efsoo.forge-llm-0.17.87'));
    mocks.extension = {
      packageJSON: { version: '0.17.86' },
      extensionPath: path.join(extensionsDir, 'efsoo.forge-llm-0.17.86'),
    };
    const workspaceRoot = mkTempDir('forge-bootstrap-broken-');
    fs.mkdirSync(path.join(workspaceRoot, '.forge'));
    fs.writeFileSync(
      path.join(workspaceRoot, '.forge', 'config.yaml'),
      'models: [unclosed\n',
      'utf8',
    );
    mocks.workspaceFolders.push({ uri: { fsPath: workspaceRoot } });

    const bootstrapped = bootstrapConfig(
      fakeContext() as unknown as Parameters<typeof bootstrapConfig>[0],
      statusBar(),
      mkTempDir('forge-bootstrap-storage-'),
      noTrust,
      absentPolicy(),
    );

    expect(bootstrapped).toBeUndefined();
    expect(mocks.warnings.join('\n')).toContain(
      'Forge 0.17.87 is installed; this window still runs 0.17.86.',
    );
  });

  it('says nothing about a reload when this window is the newest build', () => {
    const extensionsDir = mkTempDir('forge-bootstrap-extensions-');
    fs.mkdirSync(path.join(extensionsDir, 'efsoo.forge-llm-0.17.87'));
    fs.mkdirSync(path.join(extensionsDir, 'efsoo.forge-llm-0.17.86'));
    mocks.extension = {
      packageJSON: { version: '0.17.87' },
      extensionPath: path.join(extensionsDir, 'efsoo.forge-llm-0.17.87'),
    };
    const workspaceRoot = mkTempDir('forge-bootstrap-broken-');
    fs.mkdirSync(path.join(workspaceRoot, '.forge'));
    fs.writeFileSync(
      path.join(workspaceRoot, '.forge', 'config.yaml'),
      'models: [unclosed\n',
      'utf8',
    );
    mocks.workspaceFolders.push({ uri: { fsPath: workspaceRoot } });

    bootstrapConfig(
      fakeContext() as unknown as Parameters<typeof bootstrapConfig>[0],
      statusBar(),
      mkTempDir('forge-bootstrap-storage-'),
      noTrust,
      absentPolicy(),
    );

    expect(mocks.warnings.join('\n')).not.toContain('Reload the window');
  });

  /**
   * BL-026: a config the loader refuses stops activation here, and
   * `extension.ts:87` returns before `registerActivationCommands` at `:307`, so
   * `forge.movePolicy` — the command this window's own error message tells the
   * owner to run — sat in the palette with no handler. The advice was a dead end,
   * and the only way out was to hand-edit the YAML the command exists to move.
   */
  it('registers the command its own error message names, on the path it tried', async () => {
    const workspaceRoot = mkTempDir('forge-bootstrap-deadend-');
    fs.mkdirSync(path.join(workspaceRoot, '.forge'));
    fs.writeFileSync(
      path.join(workspaceRoot, '.forge', 'config.yaml'),
      'models: [unclosed\n',
      'utf8',
    );
    mocks.workspaceFolders.push({ uri: { fsPath: workspaceRoot } });
    const context = fakeContext();

    const bootstrapped = bootstrapConfig(
      context as unknown as Parameters<typeof bootstrapConfig>[0],
      statusBar(),
      mkTempDir('forge-bootstrap-storage-'),
      noTrust,
      absentPolicy(),
    );

    expect(bootstrapped).toBeUndefined();
    const recovery = mocks.registered.find((entry) => entry.id === 'forge.movePolicy');
    expect(recovery).toBeDefined();
    // Its cleanup goes in too: `context.subscriptions` is how a window releases a
    // command registered outside `registerActivationCommands`.
    expect(context.subscriptions.length).toBeGreaterThan(0);

    await recovery?.run();
    // The path `bootstrapConfig` actually tried, not a fresh lookup that could
    // land on a different layer of the pair.
    expect(mocks.runMigration).toHaveBeenCalledWith(
      path.join(workspaceRoot, '.forge', 'config.yaml'),
      { trust: GLOBAL_CONFIG_TRUST },
    );
    expect(mocks.information.mock.calls[0]?.[0]).toContain('Backup');
  });

  it('names the path it did fall back to when one exists', () => {
    const workspaceRoot = workspaceWithConfig();
    // A folder that holds no config.yaml: the other half of the same mistake.
    mocks.configFile = mkTempDir('forge-bootstrap-empty-dir-');

    const bootstrapped = bootstrapConfig(
      fakeContext() as unknown as Parameters<typeof bootstrapConfig>[0],
      statusBar(),
      mkTempDir('forge-bootstrap-storage-'),
      noTrust,
      absentPolicy(),
    );

    const used = path.join(workspaceRoot, '.forge', 'config.yaml');
    expect(bootstrapped?.configPath).toBe(used);
    expect(mocks.enterSetupMode).not.toHaveBeenCalled();
    expect(mocks.warnings).toHaveLength(1);
    expect(mocks.warnings[0]).toContain('Using ');
    expect(mocks.warnings[0]).toContain(used);
    expect(mocks.warnings[0]).toContain(' instead.');
  });

  it('says nothing when there is no setting to complain about', async () => {
    const workspaceRoot = workspaceWithConfig();
    const storagePath = mkTempDir('forge-bootstrap-storage-');
    for (const unset of [undefined, '', '   ']) {
      mocks.warnings.length = 0;
      mocks.configFile = unset;
      const bootstrapped = bootstrapConfig(
        fakeContext() as unknown as Parameters<typeof bootstrapConfig>[0],
        statusBar(),
        storagePath,
        noTrust,
        absentPolicy(),
      );
      expect(bootstrapped?.configPath).toBe(path.join(workspaceRoot, '.forge', 'config.yaml'));
      expect(mocks.warnings).toEqual([]);
    }
  });

  it('uses a setting that does resolve, without warning', () => {
    const dir = mkTempDir('forge-bootstrap-explicit-');
    fs.writeFileSync(path.join(dir, 'config.yaml'), VALID_CONFIG, 'utf8');
    mocks.configFile = dir;

    const bootstrapped = bootstrapConfig(
      fakeContext() as unknown as Parameters<typeof bootstrapConfig>[0],
      statusBar(),
      mkTempDir('forge-bootstrap-storage-'),
      noTrust,
      absentPolicy(),
    );

    // The folder form still resolves, and a warning on it would be a false alarm.
    expect(bootstrapped?.configPath).toBe(path.join(dir, 'config.yaml'));
    expect(mocks.warnings).toEqual([]);
  });
});

describe('a workspace config whose only model is held back', () => {
  const CLOUD_ONLY = `models:
  - name: m
    provider: ollama
    endpoint: https://models.example.net:11434
active_model: m
`;

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    mocks.configFile = undefined;
    mocks.changeListeners.splice(0);
    vi.mocked(vscode.window.showErrorMessage).mockClear();
    vi.mocked(vscode.window.registerWebviewViewProvider).mockClear();
    vi.mocked(vscode.commands.executeCommand).mockClear();
  });

  /** A workspace `.forge` folder holding the cloud-only config. The policy path is
   *  inside the same temp root and is never created, so the real ~/.forge is not read. */
  function heldFolder(): { storage: string; policyPath: string } {
    const root = mkTempDir('forge-bootstrap-held-');
    const storage = path.join(root, '.forge');
    fs.mkdirSync(storage);
    fs.writeFileSync(path.join(storage, 'config.yaml'), CLOUD_ONLY, 'utf8');
    return { storage, policyPath: path.join(root, 'policy', 'policy.yaml') };
  }

  /**
   * One window's trust as the tests drive it. `offer` is the modal: `decide` picks
   * the answer for each call and may approve the held items and fire the decision
   * event, as the real prompt does. `fire` is the event the forget command and a
   * Trust decision both raise.
   */
  function heldWindow(
    storage: string,
    decide: (
      call: number,
      pending: PendingTrust,
      window: { approve(pending: PendingTrust): void; fire(): void },
    ) => Promise<boolean>,
  ) {
    const state: { approval: { programs: string[]; endpoints: string[] } | undefined } = {
      approval: undefined,
    };
    const listeners: Array<() => void> = [];
    const fire = (): void => {
      for (const listener of [...listeners]) listener();
    };
    const approve = (pending: PendingTrust): void => {
      state.approval = { programs: pending.newPrograms, endpoints: pending.newEndpoints };
    };
    let calls = 0;
    const offer = vi.fn((_folder: string, pending: PendingTrust) => {
      calls += 1;
      return decide(calls, pending, { approve, fire });
    });
    const trust: WorkspaceConfigTrust = {
      trust: (dir: string) =>
        dir === storage ? { source: 'workspace', approval: state.approval } : { source: 'global' },
      reloadRequests: (listener: () => void) => {
        listeners.push(listener);
        return {
          dispose() {
            listeners.splice(listeners.indexOf(listener), 1);
          },
        };
      },
      offer,
    };
    return { trust, offer, fire, listenerCount: () => listeners.length };
  }

  const context = () =>
    fakeContext() as unknown as Parameters<typeof bootstrapAndStart>[0] & {
      subscriptions: Array<{ dispose(): void }>;
    };

  /** Writes config.yaml and raises the change event the file watcher would. */
  function editConfig(storage: string, text: string): void {
    fs.writeFileSync(path.join(storage, 'config.yaml'), text, 'utf8');
    for (const listener of [...mocks.changeListeners]) {
      listener({ fsPath: path.join(storage, 'config.yaml') });
    }
  }

  it('resolves when the owner declines, and the sidebar shows the held message', async () => {
    const { storage, policyPath } = heldFolder();
    const window = heldWindow(storage, () => Promise.resolve(false));
    const start = vi.fn(async (_loaded: ConfigBootstrap) => undefined);
    let settled = false;
    void bootstrapAndStart(context(), statusBar(), storage, window.trust, start, policyPath).then(
      () => {
        settled = true;
      },
    );
    await vi.waitFor(() => expect(settled).toBe(true));
    expect(start).not.toHaveBeenCalled();

    const [viewId, provider] =
      vi.mocked(vscode.window.registerWebviewViewProvider).mock.calls[0] ?? [];
    expect(viewId).toBe('forge.sidebar');
    const view = { webview: { options: {}, html: '' } };
    (provider as { resolveWebviewView(view: unknown): void }).resolveWebviewView(view);
    expect(view.webview.html).toContain('every model in');
    expect(view.webview.html).toContain('models.example.net');
    expect(vi.mocked(vscode.window.showErrorMessage)).toHaveBeenCalledWith(
      expect.stringContaining('every model in'),
    );
    expect(vi.mocked(vscode.commands.executeCommand)).not.toHaveBeenCalledWith(
      'workbench.action.reloadWindow',
    );
  });

  it('a later Trust loads the config in-process, with no window reload', async () => {
    const { storage, policyPath } = heldFolder();
    const window = heldWindow(storage, (call, pending, w) => {
      if (call === 1) return Promise.resolve(false);
      w.approve(pending);
      w.fire();
      return Promise.resolve(true);
    });
    const start = vi.fn(async (_loaded: ConfigBootstrap) => undefined);
    void bootstrapAndStart(context(), statusBar(), storage, window.trust, start, policyPath);
    await vi.waitFor(() => expect(window.offer).toHaveBeenCalledTimes(1));
    window.fire();
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(vi.mocked(vscode.commands.executeCommand)).not.toHaveBeenCalledWith(
      'workbench.action.reloadWindow',
    );
    const loaded = start.mock.calls[0]?.[0];
    expect(loaded?.config.models.map((model) => model.name)).toEqual(['m']);
  });

  it('an edit that removes the held model loads without approval', async () => {
    const { storage, policyPath } = heldFolder();
    const window = heldWindow(storage, () => Promise.resolve(false));
    const start = vi.fn(async (_loaded: ConfigBootstrap) => undefined);
    void bootstrapAndStart(context(), statusBar(), storage, window.trust, start, policyPath);
    await vi.waitFor(() => expect(window.offer).toHaveBeenCalledTimes(1));
    editConfig(storage, VALID_CONFIG);
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(start.mock.calls[0]?.[0].config.models.map((model) => model.name)).toEqual(['m']);
    // The loaded file still has a permissions prompt (read-only defaults), but the
    // held endpoint is gone: the second offer names no endpoint.
    expect(window.offer.mock.calls[1]?.[1].newEndpoints).toEqual([]);
  });

  it('deactivate disposes the sidebar, the watcher and the decision listener', async () => {
    const { storage, policyPath } = heldFolder();
    const window = heldWindow(storage, () => Promise.resolve(false));
    const start = vi.fn(async (_loaded: ConfigBootstrap) => undefined);
    const ctx = context();
    void bootstrapAndStart(ctx, statusBar(), storage, window.trust, start, policyPath);
    await vi.waitFor(() => expect(window.offer).toHaveBeenCalledTimes(1));
    expect(window.listenerCount()).toBe(1);
    expect(mocks.changeListeners.length).toBeGreaterThan(0);

    for (const disposable of ctx.subscriptions.splice(0)) disposable.dispose();

    expect(window.listenerCount()).toBe(0);
    expect(mocks.changeListeners).toEqual([]);
    const registration = vi.mocked(vscode.window.registerWebviewViewProvider).mock.results[0]
      ?.value as { dispose: ReturnType<typeof vi.fn> };
    expect(registration.dispose).toHaveBeenCalledTimes(1);
  });
});
