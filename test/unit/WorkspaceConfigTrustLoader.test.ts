import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as YAML from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, loadConfigDetailed } from '../../src/config/ConfigLoader';
import { endpointIds, programIds } from '../../src/config/workspaceConfigScan';
import type { ConfigTrust, ConfigTrustSource } from '../../src/config/workspaceConfigTrustRecord';

const MCP_CONFIG = `models:
  - name: m
    provider: ollama
    endpoint: http://127.0.0.1:11434
active_model: m
mcp_servers:
  - name: files
    command: npx
    args: [server-files]
`;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** A workspace folder with its `.forge` config, and a policy path that is absent
 *  unless the test writes one. */
function fixture(configText = MCP_CONFIG): { storage: string; policyPath: string; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-trust-loader-'));
  roots.push(root);
  const storage = path.join(root, '.forge');
  fs.mkdirSync(storage);
  fs.writeFileSync(path.join(storage, 'config.yaml'), configText, 'utf8');
  return { storage, policyPath: path.join(root, 'policy', 'policy.yaml'), root };
}

/** The workspace `.forge` folder is gated; any other folder is global. */
function gateOnly(gated: string, approval?: { programs: string[]; endpoints: string[] }) {
  return (dir: string): ConfigTrust =>
    dir === gated ? { source: 'workspace', approval } : { source: 'global' };
}

describe('loadConfigDetailed and the workspace trust gate', () => {
  it('holds back an unapproved workspace config: no MCP server runs, permissions are locked', () => {
    const { storage, policyPath } = fixture();
    const loaded = loadConfigDetailed(storage, {
      trust: gateOnly(storage),
      policyPath,
    });
    expect(loaded.config?.mcp_servers ?? []).toEqual([]);
    expect(loaded.config?.permissions?.fs?.write).toBe(false);
    expect(loaded.pendingTrust?.newPrograms.length).toBe(1);
    expect(loaded.pendingTrust?.lines.join('\n')).toContain('files');
  });

  it('keeps global storage ungated: the same config loads in full', () => {
    const { storage, policyPath } = fixture();
    const loaded = loadConfigDetailed(storage, {
      trust: () => ({ source: 'global' }),
      policyPath,
    });
    expect(loaded.config?.mcp_servers).toHaveLength(1);
    expect(loaded.pendingTrust).toBeUndefined();
  });

  it('keeps a forge.configFile outside the workspace .forge folder ungated', () => {
    const { storage, policyPath, root } = fixture();
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'config.yaml'), MCP_CONFIG, 'utf8');
    const loaded = loadConfigDetailed(elsewhere, { trust: gateOnly(storage), policyPath });
    expect(loaded.config?.mcp_servers).toHaveLength(1);
    expect(loaded.pendingTrust).toBeUndefined();
  });

  it('loads the approved items in full once the owner has trusted them', () => {
    const { storage, policyPath } = fixture();
    const raw = YAML.parse(MCP_CONFIG) as Record<string, unknown>;
    const approval = { programs: programIds(raw), endpoints: endpointIds(raw) };
    const loaded = loadConfigDetailed(storage, {
      trust: gateOnly(storage, approval),
      policyPath,
    });
    expect(loaded.config?.mcp_servers).toHaveLength(1);
    expect(loaded.pendingTrust).toBeUndefined();
  });

  it('reads the trust source on every load, so a later decision applies without a restart', () => {
    const { storage, policyPath } = fixture();
    const raw = YAML.parse(MCP_CONFIG) as Record<string, unknown>;
    const trust = vi.fn<ConfigTrustSource>(gateOnly(storage));
    expect(loadConfigDetailed(storage, { trust, policyPath }).config?.mcp_servers ?? []).toEqual(
      [],
    );
    trust.mockImplementation(
      gateOnly(storage, { programs: programIds(raw), endpoints: endpointIds(raw) }),
    );
    expect(loadConfigDetailed(storage, { trust, policyPath }).config?.mcp_servers).toHaveLength(1);
    expect(trust).toHaveBeenCalledTimes(2);
  });

  it('with policy.yaml present, the gate changes nothing', () => {
    const { storage, policyPath } = fixture(
      'models:\n  - name: m\n    provider: ollama\n    endpoint: http://127.0.0.1:11434\nactive_model: m\n',
    );
    fs.mkdirSync(path.dirname(policyPath), { recursive: true });
    fs.writeFileSync(policyPath, 'permissions:\n  fs:\n    write: true\n    read: true\n', 'utf8');
    const gated = loadConfigDetailed(storage, { trust: gateOnly(storage), policyPath });
    const global = loadConfigDetailed(storage, { trust: () => ({ source: 'global' }), policyPath });
    expect(gated.pendingTrust).toBeUndefined();
    expect(gated.config).toEqual(global.config);
    expect(gated.config?.permissions?.fs?.write).toBe(true);
  });
});

/** A model on a non-loopback host: the whole config is one held endpoint. */
const CLOUD_ONLY = `models:
  - name: m
    provider: ollama
    endpoint: https://models.example.net:11434
active_model: m
`;

/** A policy file that exists, so the policy-present rules apply. */
function writePolicy(policyPath: string): void {
  fs.mkdirSync(path.dirname(policyPath), { recursive: true });
  fs.writeFileSync(policyPath, 'permissions:\n  fs:\n    write: true\n    read: true\n', 'utf8');
}

describe('a workspace config whose only model is held back', () => {
  it('returns the prompt with no config, instead of the bare schema error', () => {
    const { storage, policyPath } = fixture(CLOUD_ONLY);
    const loaded = loadConfigDetailed(storage, { trust: gateOnly(storage), policyPath });
    expect(loaded.config).toBeUndefined();
    expect(loaded.pendingTrust?.newEndpoints).toHaveLength(1);
  });

  it('loads normally once the owner approves the endpoint', () => {
    const { storage, policyPath } = fixture(CLOUD_ONLY);
    const raw = YAML.parse(CLOUD_ONLY) as Record<string, unknown>;
    const approval = { programs: programIds(raw), endpoints: endpointIds(raw) };
    const loaded = loadConfigDetailed(storage, { trust: gateOnly(storage, approval), policyPath });
    expect(loaded.config?.models.map((model) => model.name)).toEqual(['m']);
    expect(loaded.pendingTrust).toBeUndefined();
  });

  it('loadConfig names the cause when the owner has not decided', () => {
    const { storage, policyPath } = fixture(CLOUD_ONLY);
    const load = () => loadConfig(storage, { trust: gateOnly(storage), policyPath });
    expect(load).toThrow(/every model in .*config\.yaml needs your approval/);
    expect(load).toThrow(/models\.example\.net/);
    expect(load).not.toThrow(/At least one model/);
  });
});

describe('with policy.yaml present, the exec fields it refuses stay refused', () => {
  it('a stop_command in the workspace config gets the old refusal, not a prompt', () => {
    const { storage, policyPath } = fixture(
      'models:\n  - name: m\n    provider: ollama\n    endpoint: http://127.0.0.1:11434\n    stop_command: pkill ollama\nactive_model: m\n',
    );
    writePolicy(policyPath);
    const load = () => loadConfigDetailed(storage, { trust: gateOnly(storage), policyPath });
    expect(load).toThrow(/names programs Forge runs/);
    expect(load).toThrow(/policy\.yaml/);
  });

  it('a models[].cli in the workspace config still prompts', () => {
    const { storage, policyPath } = fixture(
      'models:\n  - name: m\n    provider: ollama\n    endpoint: http://127.0.0.1:11434\n    cli: claude\nactive_model: m\n',
    );
    writePolicy(policyPath);
    const loaded = loadConfigDetailed(storage, { trust: gateOnly(storage), policyPath });
    expect(loaded.pendingTrust?.newPrograms).toHaveLength(1);
  });
});
