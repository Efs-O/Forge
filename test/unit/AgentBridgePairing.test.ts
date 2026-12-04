import { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { AgentBridgeConfigSchema } from '../../src/config/agentBridgeSchema';
import {
  createBridgePairing,
  BRIDGE_PAIRING_KEY,
} from '../../src/agentMesh/bridge/agentBridgeProtocol';
import {
  AgentBridgePairingVault,
  importBridgePairing,
  validatePairingWorkspace,
  BRIDGE_PAIRING_WARNING,
} from '../../src/vscode/agentBridgeSetup';

vi.mock('vscode', () => ({}));
describe('bridge pairing SecretStorage lifecycle', () => {
  function fixture() {
    const data = new Map<string, string>();
    const listeners = new Set<(e: { key: string }) => void>();
    const changed = vi.fn();
    const error = vi.fn();
    const secrets = {
      get: async (key: string) => data.get(key),
      store: vi.fn(async (key: string, value: string) => {
        data.set(key, value);
        for (const listener of listeners) listener({ key });
      }),
      delete: vi.fn(async (key: string) => {
        data.delete(key);
        for (const listener of listeners) listener({ key });
      }),
      onDidChange: (listener: (e: { key: string }) => void) => {
        listeners.add(listener);
        return {
          dispose: () => {
            listeners.delete(listener);
          },
        };
      },
    };
    const vault = new AgentBridgePairingVault(secrets, changed, error);
    return { vault, secrets, data, changed, error, listeners };
  }
  it('writes one strict secret bundle, fences change immediately, unpairs and disposes listener', async () => {
    const f = fixture();
    const pair = createBridgePairing(randomUUID(), randomUUID());
    await f.vault.save(pair);
    expect(f.vault.pairing).toEqual(pair);
    expect([...f.data.keys()]).toEqual([BRIDGE_PAIRING_KEY]);
    const generation = f.vault.generation;
    const unpair = f.vault.unpair();
    expect(f.vault.pairing).toBeUndefined();
    expect(f.vault.generation).toBeGreaterThan(generation);
    await unpair;
    expect(f.data.size).toBe(0);
    f.vault.dispose();
    expect(f.listeners.size).toBe(0);
  });
  it('imports only bounded strict bundles and confirms local workspace mapping', () => {
    const pair = createBridgePairing(randomUUID(), randomUUID());
    expect(importBridgePairing(Buffer.from(JSON.stringify(pair)).toString('base64url'))).toEqual(
      pair,
    );
    expect(() => importBridgePairing('x'.repeat(2049))).toThrow();
    expect(() =>
      importBridgePairing(
        Buffer.from(JSON.stringify({ ...pair, extra: true })).toString('base64url'),
      ),
    ).toThrow();
    const config = AgentBridgeConfigSchema.parse({
      machine: 'laptop',
      workspace: { id: pair.laptop_workspace, root: process.cwd() },
    });
    expect(() => validatePairingWorkspace(pair, config)).not.toThrow();
    expect(() => validatePairingWorkspace(pair, { ...config, machine: 'desktop' })).toThrow(
      'workspace',
    );
  });
  it('rejects corrupt storage and reused re-pair identity rather than silently accepting either', async () => {
    const f = fixture();
    const pair = createBridgePairing(randomUUID(), randomUUID());
    await f.vault.save(pair);
    await expect(f.vault.save(pair)).rejects.toThrow('new pairing');
    f.data.set(BRIDGE_PAIRING_KEY, '{}');
    await expect(f.vault.reload()).rejects.toThrow();
    f.vault.dispose();
  });
  it('pins the honest CLI warning exactly', () => {
    expect(BRIDGE_PAIRING_WARNING).toBe(
      "Pairing lets the other machine start native Forge work under this machine's tool policy. If allow_unrestricted_cli is enabled, it can also start unrestricted Codex tasks; Forge approval cards do not gate those tasks.",
    );
  });
});
