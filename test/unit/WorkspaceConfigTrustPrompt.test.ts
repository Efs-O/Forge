import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PendingTrust } from '../../src/config/workspaceConfigTrust';
import { loadConfigDetailed } from '../../src/config/ConfigLoader';
import { WORKSPACE_TRUST_STATE_KEY } from '../../src/config/workspaceConfigTrustRecord';
import {
  createWorkspaceConfigTrust,
  type WorkspaceConfigTrustContext,
  FORGET_WORKSPACE_TRUST_COMMAND,
  realpathOf,
  workspaceConfigTrustSource,
} from '../../src/vscode/workspaceConfigTrustPrompt';

const vs = vi.hoisted(() => ({
  trusted: true,
  /** The `forge.configFile` setting, read live by the reader. */
  configFile: undefined as string | undefined,
  commands: new Map<string, () => unknown>(),
  warning: vi.fn<(...args: unknown[]) => Promise<string | undefined>>(),
  info: vi.fn<(...args: unknown[]) => Promise<undefined>>(),
}));

vi.mock('../../src/util/logger', () => ({
  getLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));

vi.mock('vscode', () => ({
  workspace: {
    get isTrusted() {
      return vs.trusted;
    },
    onDidGrantWorkspaceTrust: () => ({ dispose() {} }),
    getConfiguration: () => ({ get: () => vs.configFile }),
  },
  commands: {
    registerCommand: (id: string, run: () => unknown) => {
      vs.commands.set(id, run);
      return { dispose() {} };
    },
  },
  window: { showWarningMessage: vs.warning, showInformationMessage: vs.info },
  EventEmitter: class<T> {
    private readonly listeners: Array<(value: T) => void> = [];
    readonly event = (listener: (value: T) => void) => {
      this.listeners.push(listener);
      return { dispose() {} };
    };
    fire(value: T) {
      for (const listener of this.listeners) listener(value);
    }
    dispose() {}
  },
}));

const PENDING: PendingTrust = {
  newPrograms: ['mcp:["files","npx",["x"]]'],
  newEndpoints: [],
  lines: ['mcp_servers: files runs npx'],
};

const dirs: string[] = [];
let store: Map<string, unknown>;
let context: WorkspaceConfigTrustContext;
let forgeDir: string;

function makeContext(): WorkspaceConfigTrustContext {
  store = new Map<string, unknown>();
  return {
    subscriptions: [],
    globalState: {
      get: (key: string) => store.get(key),
      update: (key: string, value: unknown) => {
        store.set(key, value);
        return Promise.resolve();
      },
    },
  };
}

beforeEach(() => {
  vs.trusted = true;
  vs.configFile = undefined;
  vs.commands.clear();
  vs.warning.mockReset();
  vs.info.mockReset().mockResolvedValue(undefined);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-trust-prompt-'));
  dirs.push(root);
  forgeDir = path.join(root, '.forge');
  fs.mkdirSync(forgeDir);
  context = makeContext();
});

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('workspaceConfigTrustSource', () => {
  it('reads only the workspace .forge folder as gated; any other storage path is global', () => {
    const source = workspaceConfigTrustSource(context, forgeDir);
    expect(source(path.join(os.tmpdir(), 'elsewhere'))).toEqual({ source: 'global' });
    expect(source(forgeDir)).toEqual({ source: 'workspace', approval: undefined });
  });

  it('reads an unapproved workspace in Restricted Mode, with no record needed', () => {
    vs.trusted = false;
    const source = workspaceConfigTrustSource(context, forgeDir);
    expect(source(forgeDir)).toEqual({ source: 'workspace', approval: undefined });
  });

  it('re-reads the record on every call, so a later decision is seen without a restart', () => {
    const source = workspaceConfigTrustSource(context, forgeDir);
    expect(source(forgeDir)).toEqual({ source: 'workspace', approval: undefined });
    store.set(WORKSPACE_TRUST_STATE_KEY, {
      [realpathOf(forgeDir)]: {
        approvedAt: '2026-12-30T00:00:00.000Z',
        programs: ['p1'],
        endpoints: [],
      },
    });
    expect(source(forgeDir)).toEqual({
      source: 'workspace',
      approval: { programs: ['p1'], endpoints: [] },
    });
  });
});

describe('forget command', () => {
  it('clears every approval and declined item, so the next load asks again', async () => {
    store.set(WORKSPACE_TRUST_STATE_KEY, {
      [realpathOf(forgeDir)]: {
        approvedAt: 'x',
        programs: ['p1'],
        endpoints: [],
        declined: ['p2'],
      },
    });
    createWorkspaceConfigTrust(context, forgeDir);
    const forget = vs.commands.get(FORGET_WORKSPACE_TRUST_COMMAND);
    expect(forget).toBeDefined();
    await forget!();
    expect(store.get(WORKSPACE_TRUST_STATE_KEY)).toEqual({});
    const source = workspaceConfigTrustSource(context, forgeDir);
    expect(source(forgeDir)).toEqual({ source: 'workspace', approval: undefined });
  });
});

describe('the modal', () => {
  it('never shows in Restricted Mode', () => {
    vs.trusted = false;
    const trust = createWorkspaceConfigTrust(context, forgeDir);
    trust.offer(forgeDir, PENDING);
    expect(vs.warning).not.toHaveBeenCalled();
  });

  it('records a trusted approval and fires the reload event', async () => {
    vs.warning.mockResolvedValueOnce('Trust these settings');
    const trust = createWorkspaceConfigTrust(context, forgeDir);
    const reloads = vi.fn();
    trust.reloadRequests(reloads);
    trust.offer(forgeDir, PENDING);
    await vi.waitFor(() => expect(reloads).toHaveBeenCalledTimes(1));
    expect(workspaceConfigTrustSource(context, forgeDir)(forgeDir)).toEqual({
      source: 'workspace',
      approval: { programs: PENDING.newPrograms, endpoints: [] },
    });
  });

  it('does not ask again about items the owner kept off', async () => {
    vs.warning.mockResolvedValue('Keep them off');
    const trust = createWorkspaceConfigTrust(context, forgeDir);
    trust.offer(forgeDir, PENDING);
    await vi.waitFor(() => expect(store.get(WORKSPACE_TRUST_STATE_KEY)).toBeDefined());
    trust.offer(forgeDir, PENDING);
    await Promise.resolve();
    expect(vs.warning).toHaveBeenCalledTimes(1);
  });

  it('treats a dismissed modal as no, the same as keep them off', async () => {
    vs.warning.mockResolvedValue(undefined);
    const trust = createWorkspaceConfigTrust(context, forgeDir);
    trust.offer(forgeDir, PENDING);
    await vi.waitFor(() => expect(store.get(WORKSPACE_TRUST_STATE_KEY)).toBeDefined());
    trust.offer(forgeDir, PENDING);
    await Promise.resolve();
    expect(vs.warning).toHaveBeenCalledTimes(1);
    expect(workspaceConfigTrustSource(context, forgeDir)(forgeDir)).toEqual({
      source: 'workspace',
      approval: undefined,
    });
  });

  it('asks again when a new item appears after a decline', async () => {
    vs.warning.mockResolvedValue('Keep them off');
    const trust = createWorkspaceConfigTrust(context, forgeDir);
    trust.offer(forgeDir, PENDING);
    await vi.waitFor(() => expect(store.get(WORKSPACE_TRUST_STATE_KEY)).toBeDefined());
    const added: PendingTrust = { ...PENDING, newEndpoints: ['https://example.com'] };
    trust.offer(forgeDir, added);
    await vi.waitFor(() => expect(vs.warning).toHaveBeenCalledTimes(2));
  });
});

describe('forge.configFile decides the trust source, not where the file lives', () => {
  const MCP_CONFIG = [
    'models:',
    '  - name: m',
    '    provider: ollama',
    '    endpoint: http://127.0.0.1:11434',
    'active_model: m',
    'mcp_servers:',
    '  - name: files',
    '    command: npx',
    '    args: [server-files]',
    '',
  ].join('\n');

  it('loads a forge.configFile that points into the workspace .forge folder ungated', () => {
    const configPath = path.join(forgeDir, 'config.yaml');
    fs.writeFileSync(configPath, MCP_CONFIG, 'utf8');
    vs.configFile = configPath;
    const trust = workspaceConfigTrustSource(context, forgeDir);
    expect(trust(forgeDir)).toEqual({ source: 'global' });
    const loaded = loadConfigDetailed(forgeDir, {
      trust,
      policyPath: path.join(path.dirname(forgeDir), 'policy.yaml'),
    });
    expect(loaded.config?.mcp_servers).toHaveLength(1);
    expect(loaded.pendingTrust).toBeUndefined();
  });

  it('still gates the same folder when forge.configFile is unset', () => {
    fs.writeFileSync(path.join(forgeDir, 'config.yaml'), MCP_CONFIG, 'utf8');
    vs.configFile = undefined;
    const trust = workspaceConfigTrustSource(context, forgeDir);
    const loaded = loadConfigDetailed(forgeDir, {
      trust,
      policyPath: path.join(path.dirname(forgeDir), 'policy.yaml'),
    });
    expect(loaded.config?.mcp_servers ?? []).toEqual([]);
    expect(loaded.pendingTrust?.newPrograms).toHaveLength(1);
  });
});
