import { describe, expect, it } from 'vitest';
import type { input } from 'zod';
import { AgentLinksConfigSchema } from '../../src/config/agentBusSchema';
import type { PermissionsSchema } from '../../src/config/permissionsSchema';
import type { ForgeConfig } from '../../src/config/types';
import { ForgeConfigSchema } from '../../src/config/schema';
import { makeOllamaStarterConfig } from '../../src/config/StarterConfig';
import {
  permissionsSuppressedByBlock,
  resolveToolPermissions,
} from '../../src/tools/PermissionResolver';

function configWith(permissions?: input<typeof PermissionsSchema>): ForgeConfig {
  return {
    models: [{ name: 'test', gguf_path: '/model.gguf' }],
    active_model: 'test',
    llama_server: { binary: '/llama-server' },
    agent_links: AgentLinksConfigSchema.parse({}),
    // Keep omissions distinct from explicit denials for suppression warnings.
    ...(permissions ? { permissions: permissions as ForgeConfig['permissions'] } : {}),
  };
}

describe('resolveToolPermissions', () => {
  it('leaves the shell unset so the call site selects the platform default', () => {
    const parsed = ForgeConfigSchema.parse({
      models: [{ name: 'test', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
      active_model: 'test',
      llama_server: {},
    });
    expect(parsed.permissions?.exec?.shell).toBeUndefined();
  });

  it('accepts the shell choice and inert legacy shell_scripts key', () => {
    const parsed = ForgeConfigSchema.parse({
      models: [{ name: 'test', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
      active_model: 'test',
      llama_server: {},
      permissions: { exec: { headless: true, shell: 'bash', shell_scripts: true } },
    });
    expect(parsed.permissions?.exec?.shell).toBe('bash');
    expect(parsed.permissions?.exec?.shell_scripts).toBe(true);

    const starter = ForgeConfigSchema.parse(
      makeOllamaStarterConfig('http://127.0.0.1:11434', ['test']),
    );
    expect(starter.permissions?.exec).toEqual({
      terminal: false,
      headless: true,
      shell_scripts: false,
    });

    const legacyConfig = configWith();
    expect(legacyConfig.permissions?.exec?.shell_scripts === true).toBe(false);
    expect(resolveToolPermissions(legacyConfig).has('headless')).toBe(true);
  });

  it('accepts legacy shell_scripts without requiring headless', () => {
    const result = ForgeConfigSchema.safeParse({
      models: [{ name: 'test', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
      active_model: 'test',
      llama_server: {},
      permissions: { exec: { shell_scripts: true } },
    });
    expect(result.success).toBe(true);
  });

  it('preserves legacy access when the permissions block is omitted', () => {
    expect([...resolveToolPermissions(configWith())]).toEqual([
      'read',
      'write',
      'delete',
      'terminal',
      'headless',
      'search',
      'fetch',
      'git-read',
      'git-write',
      'delegate',
    ]);
  });

  it('uses safe group defaults when the permissions block is present', () => {
    expect([...resolveToolPermissions(configWith({}))]).toEqual([
      'read',
      'write',
      'git-read',
      'delegate',
    ]);
  });

  it('honors every explicit disable and enable independently', () => {
    const allowed = resolveToolPermissions(
      configWith({
        fs: { read: false, write: false, delete: true },
        net: { search: true, fetch: false },
        exec: { terminal: true, headless: false },
        git: { read: false, write: true },
      }),
    );
    expect([...allowed]).toEqual(['delete', 'search', 'terminal', 'git-write', 'delegate']);
  });

  it('grants delegate with the key absent, and denies only an explicit false', () => {
    // 2026-12-01 (AGENT_HANDOFF_SIMPLIFY_PLAN.md decision 2): hand-off is on
    // out of the box, so every default site reads true.
    expect(resolveToolPermissions(configWith()).has('delegate')).toBe(true);
    expect(resolveToolPermissions(configWith({})).has('delegate')).toBe(true);
    expect(resolveToolPermissions(configWith({ agents: {} })).has('delegate')).toBe(true);
    // An explicit false is a decision and still hides the tools.
    expect(
      resolveToolPermissions(configWith({ agents: { delegate: false } })).has('delegate'),
    ).toBe(false);
  });

  it('grants delegate on an explicit agents.delegate: true, and nothing else widens', () => {
    const allowed = resolveToolPermissions(configWith({ agents: { delegate: true } }));
    expect(allowed.has('delegate')).toBe(true);
    // delegation on-by-default must not widen any other group past its defaults
    expect([...allowed]).toEqual(['read', 'write', 'git-read', 'delegate']);
  });

  it('accepts the deprecated cloud_workers key but grants nothing for it', () => {
    // dispatch_workers is gone; the key stays schema-valid only so an existing
    // config.yaml keeps booting. It must not widen the capability set.
    const allowed = resolveToolPermissions(
      configWith({ agents: { delegate: true, cloud_workers: true } }),
    );
    expect([...allowed]).toEqual(['read', 'write', 'git-read', 'delegate']);
  });

  it('never grants browser or desktop via the legacy fallback or group defaults', () => {
    expect(resolveToolPermissions(configWith()).has('browser')).toBe(false);
    expect(resolveToolPermissions(configWith()).has('desktop')).toBe(false);
    expect(resolveToolPermissions(configWith({})).has('browser')).toBe(false);
    expect(resolveToolPermissions(configWith({})).has('desktop')).toBe(false);
    expect(resolveToolPermissions(configWith({ fs: {} })).has('browser')).toBe(false);
    expect(resolveToolPermissions(configWith({ fs: {} })).has('desktop')).toBe(false);
  });

  it('grants browser only on an explicit permissions.browser.enabled: true', () => {
    const allowed = resolveToolPermissions(configWith({ browser: { enabled: true } }));
    expect(allowed.has('browser')).toBe(true);
    expect(allowed.has('desktop')).toBe(false);
    expect([...allowed]).toEqual(['read', 'write', 'git-read', 'delegate', 'browser']);
  });

  it('grants desktop only on an explicit permissions.desktop.enabled: true', () => {
    const allowed = resolveToolPermissions(configWith({ desktop: { enabled: true } }));
    expect(allowed.has('desktop')).toBe(true);
    expect(allowed.has('browser')).toBe(false);
    expect([...allowed]).toEqual(['read', 'write', 'git-read', 'delegate', 'desktop']);
  });
});

// The block is all-or-nothing: naming one group makes the schema defaults
// authoritative for every other group, so a capability can go dark without
// ever being switched off. The only symptom is a missing tool.
describe('permissionsSuppressedByBlock', () => {
  it('reports nothing when no permissions block is present', () => {
    expect(permissionsSuppressedByBlock(configWith())).toEqual([]);
  });

  it('names the config keys that adding one group silently switched off', () => {
    expect(permissionsSuppressedByBlock(configWith({ fs: { delete: true } }))).toEqual([
      'exec.terminal',
      'exec.headless',
      'net.search',
      'net.fetch',
      'git.write',
      'browser',
      'desktop',
    ]);
  });

  // The shipped example config denies most of these deliberately. Warning about
  // a decision someone already made trains people to ignore the message.
  it('stays silent about capabilities that were explicitly denied', () => {
    const permissions = {
      fs: { read: true, write: true, delete: false },
      net: { search: false, fetch: false },
      exec: { terminal: false, headless: false },
      git: { read: true, write: false },
      browser: { enabled: false },
      desktop: { enabled: false },
    };
    expect(permissionsSuppressedByBlock(configWith(permissions))).toEqual([]);
  });

  it('reports nothing when every capability is granted back', () => {
    const permissions = {
      fs: { delete: true },
      net: { search: true, fetch: true },
      exec: { terminal: true, headless: true },
      git: { write: true },
      browser: { enabled: true },
      desktop: { enabled: true },
    };
    expect(permissionsSuppressedByBlock(configWith(permissions))).toEqual([]);
  });
});
