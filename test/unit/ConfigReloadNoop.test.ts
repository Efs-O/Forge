import { afterEach, describe, expect, it, vi } from 'vitest';
import { ForgeConfigSchema } from '../../src/config/schema';
import type { ForgeConfig } from '../../src/config/types';
import { GLOBAL_CONFIG_TRUST } from '../../src/config/workspaceConfigTrustRecord';
import { watchForgeConfig } from '../../src/vscode/configReload';

const configTrust = {
  trust: GLOBAL_CONFIG_TRUST,
  reloadRequests: () => ({ dispose() {} }),
  offer: () => Promise.resolve(false),
};

const { reload } = vi.hoisted(() => ({
  reload: { callback: undefined as undefined | ((config: ForgeConfig | null) => void) },
}));
vi.mock('../../src/config/configWatcher', () => ({
  watchForgeConfigPaths: (options: { onReload: typeof reload.callback }) => {
    reload.callback = options.onReload;
    return { dispose() {} };
  },
}));
afterEach(() => vi.restoreAllMocks());

describe('effective config reload', () => {
  const config = () =>
    ForgeConfigSchema.parse({
      models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
      active_model: 'm',
    });

  it('does not reapply duplicate saves, key reordering, or a restored active selection', () => {
    const current = config();
    const apply = vi.fn();
    watchForgeConfig({
      configPath: 'config.yaml',
      configTrust,
      getConfig: () => current,
      onReloaded: apply,
    });
    reload.callback!(config());
    reload.callback!({ ...config(), active_model: null });
    reload.callback!(Object.fromEntries(Object.entries(config()).reverse()) as ForgeConfig);
    expect(apply).not.toHaveBeenCalled();
  });

  it('still applies a real setting change', () => {
    const current = config();
    const apply = vi.fn();
    watchForgeConfig({
      configPath: 'config.yaml',
      configTrust,
      getConfig: () => current,
      onReloaded: apply,
    });
    const next = { ...config(), log_level: 'debug' as const };
    reload.callback!(next);
    expect(apply).toHaveBeenCalledExactlyOnceWith(next);
  });
});
