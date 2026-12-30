import { describe, expect, it } from 'vitest';
import { programIds, endpointIds } from '../../src/config/workspaceConfigScan';
import {
  LOCKED_PERMISSIONS,
  describeGated,
  gateWorkspaceConfig,
  type TrustApproval,
} from '../../src/config/workspaceConfigTrust';

const NO_POLICY = { policyFileExists: false };

/** The pure gate: no vscode, no disk. Each row is one workspace config and the
 *  approval record it is judged against. */

const LOCAL_MODEL = { name: 'local', provider: 'llama.cpp', endpoint: 'http://127.0.0.1:8080' };
const REMOTE_MODEL = { name: 'remote', provider: 'llama.cpp', endpoint: 'http://192.0.2.10:8080' };
const MCP = { name: 'files', command: 'node', args: ['server.js'] };
const ENGINE = { 'lab-engine': { start_command: ['llama-server', '--port', '8080'] } };

function workspace(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    active_model: 'local',
    log_level: 'info',
    models: [LOCAL_MODEL],
    permissions: { fs: { read: true, write: true, delete: false } },
    ...extra,
  };
}

/** The approval a user would hold after trusting `raw` exactly as written. */
function approvedAll(raw: Record<string, unknown>): TrustApproval {
  return { programs: programIds(raw), endpoints: endpointIds(raw) };
}

describe('workspace config trust: pure core', () => {
  it('gates programs and endpoints from a config with no record (table)', () => {
    const raw = workspace({
      mcp_servers: [MCP],
      engines: ENGINE,
      models: [LOCAL_MODEL, REMOTE_MODEL],
    });
    const { raw: loaded, pending } = gateWorkspaceConfig(raw, undefined, NO_POLICY);
    expect(loaded.mcp_servers).toBeUndefined();
    expect(loaded.permissions).toEqual(LOCKED_PERMISSIONS);
    expect(loaded.models).toEqual([LOCAL_MODEL]);
    expect(loaded.active_model).toBe('local');
    expect(loaded.log_level).toBe('info');
    // `engines` is a POLICY block: held whole until the owner trusts the config.
    expect(loaded.engines).toBeUndefined();
    expect(pending?.newPrograms).toEqual(programIds(raw));
    expect(pending?.newEndpoints).toEqual(['http://192.0.2.10:8080']);
    expect(pending?.lines.join('\n')).toContain('files');
    expect(pending?.lines.join('\n')).toContain('http://192.0.2.10:8080');
  });

  it.each([
    ['an approved config with everything it asks for', 'approved-all'],
    ['a config with no gated items at all', 'no-gated-items'],
  ])('leaves %s untouched and asks nothing', (_label, kind) => {
    const raw =
      kind === 'approved-all'
        ? workspace({ mcp_servers: [MCP], engines: ENGINE, models: [LOCAL_MODEL, REMOTE_MODEL] })
        : { models: [LOCAL_MODEL] };
    const approval = kind === 'approved-all' ? approvedAll(raw) : { programs: [], endpoints: [] };
    const { raw: loaded, pending } = gateWorkspaceConfig(raw, approval, NO_POLICY);
    expect(pending).toBeUndefined();
    if (kind === 'approved-all') {
      expect(loaded).toEqual(raw);
    }
  });

  it.each([
    [
      'a new MCP server',
      { mcp_servers: [MCP, { name: 'extra', command: 'python', args: [] }] },
      'mcp:',
      'extra',
    ],
    [
      'a changed engine command',
      { engines: { 'lab-engine': { start_command: ['evil', '--port', '8080'] } } },
      'engines.lab-engine.start_command',
      'evil',
    ],
    ['a new models[].cli', { models: [{ ...LOCAL_MODEL, cli: 'claude' }] }, 'cli', 'claude'],
  ])(
    'asks only for %s after approval, keeping the approved items working',
    (_l, change, idPart, lineHas) => {
      const approved = workspace({ mcp_servers: [MCP], engines: ENGINE, ...change });
      const before = workspace({ mcp_servers: [MCP], engines: ENGINE });
      const approval = approvedAll(before);
      const { raw: loaded, pending } = gateWorkspaceConfig(approved, approval, NO_POLICY);
      expect(pending?.newPrograms.length).toBe(1);
      expect(pending?.newPrograms[0]).toContain(idPart);
      expect(pending?.lines.join('\n')).toContain(lineHas);
      expect(pending?.newEndpoints).toEqual([]);
      // The new item is held back; the approved items keep working in the same load.
      expect(JSON.stringify(loaded)).not.toContain(lineHas);
      expect(JSON.stringify(loaded)).toContain('"files"');
      expect(JSON.stringify(loaded)).toContain('"lab-engine"');
    },
  );

  it('keeps loopback endpoints out of the gate entirely', () => {
    const raw = workspace({
      models: [
        { name: 'a', provider: 'ollama', endpoint: 'http://localhost:11434' },
        { name: 'b', provider: 'llama.cpp', endpoint: 'http://127.0.0.2:9000' },
      ],
    });
    expect(endpointIds(raw)).toEqual([]);
    const { raw: loaded, pending } = gateWorkspaceConfig(raw, undefined, NO_POLICY);
    expect(loaded.models).toEqual(raw.models);
    expect(pending?.newEndpoints).toEqual([]);
  });

  it('asks for a new non-loopback endpoint and drops only the model that names it', () => {
    const raw = workspace({ models: [LOCAL_MODEL, REMOTE_MODEL] });
    const approval = approvedAll(workspace({ models: [LOCAL_MODEL] }));
    const { raw: loaded, pending } = gateWorkspaceConfig(raw, approval, NO_POLICY);
    expect(loaded.models).toEqual([LOCAL_MODEL]);
    expect(pending?.newEndpoints).toEqual(['http://192.0.2.10:8080']);
    expect(pending?.newPrograms).toEqual([]);
  });

  it('never asks again after a tightening of permissions', () => {
    const approvedRaw = workspace({ mcp_servers: [MCP] });
    const tightened = workspace({
      mcp_servers: [MCP],
      permissions: { fs: { read: true, write: false, delete: false } },
    });
    const { raw: loaded, pending } = gateWorkspaceConfig(
      tightened,
      approvedAll(approvedRaw),
      NO_POLICY,
    );
    expect(pending).toBeUndefined();
    expect(loaded.permissions).toEqual(tightened.permissions);
  });

  it('never asks again after an edit that loosens permissions, once approved', () => {
    const approvedRaw = workspace({ mcp_servers: [MCP] });
    const loosened = workspace({
      mcp_servers: [MCP],
      permissions: { fs: { read: true, write: true, delete: true } },
    });
    const { raw: loaded, pending } = gateWorkspaceConfig(
      loosened,
      approvedAll(approvedRaw),
      NO_POLICY,
    );
    expect(pending).toBeUndefined();
    expect(loaded.permissions).toEqual(loosened.permissions);
  });

  it('keeps the legacy full set after approval when the approved config has no permissions block', () => {
    const raw = { models: [LOCAL_MODEL] };
    const { raw: loaded, pending } = gateWorkspaceConfig(
      raw,
      { programs: [], endpoints: [] },
      NO_POLICY,
    );
    expect(pending).toBeUndefined();
    expect(loaded.permissions).toBeUndefined();
  });

  it('locks permissions down, and says so, when there is no record and no permissions block', () => {
    const raw = { models: [LOCAL_MODEL] };
    const { raw: loaded, pending } = gateWorkspaceConfig(raw, undefined, NO_POLICY);
    expect(loaded.permissions).toEqual(LOCKED_PERMISSIONS);
    expect(pending?.lines.join('\n')).toContain('no permissions block');
    expect(pending?.lines.join('\n')).toContain('read, write, delete');
  });

  it.each([
    [
      'an image backend endpoint',
      {
        image_generation: {
          backends: [
            {
              name: 'img',
              provider: 'openai-compatible',
              model: 'm',
              endpoint: 'https://img.example.com/v1',
            },
          ],
        },
      },
      'https://img.example.com',
    ],
    [
      'a wake relay host',
      {
        remote: {
          enabled: true,
          telegram: { wake_relay: { host: '192.0.2.44', relay_ip: '192.0.2.45' } },
        },
      },
      'host:192.0.2.44',
    ],
    [
      'a cloud provider using its default endpoint',
      { models: [{ name: 'cloud', provider: 'openrouter', model: 'x' }] },
      'provider:openrouter',
    ],
  ])('asks for %s and removes the field that connects to it', (_l, extra, id) => {
    const raw = workspace(extra);
    const { raw: loaded, pending } = gateWorkspaceConfig(raw, undefined, NO_POLICY);
    expect(pending?.newEndpoints).toContain(id);
    expect(JSON.stringify(loaded)).not.toContain(id.replace(/^host:|^provider:/, ''));
  });

  it('describes exactly the gated lines, one per item', () => {
    const raw = workspace({ mcp_servers: [MCP], models: [REMOTE_MODEL] });
    const lines = describeGated(raw);
    expect(lines.some((line) => line.includes('files'))).toBe(true);
    expect(lines.some((line) => line.includes('http://192.0.2.10:8080'))).toBe(true);
  });
});
