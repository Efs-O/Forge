import { ForgeConfigSchema } from '../../src/config/schema';
import type { ForgeConfig } from '../../src/config/types';

/**
 * A typed `ForgeConfig` for a unit test: the schema's own defaults for every
 * block (so required fields such as `agent_links` are present), then the
 * test's overrides on top. The base has one model, `primary`, because the
 * schema refuses an empty list; a test that needs none passes `models: []`.
 *
 * The baseline, not the worst case: `maximalConfig()` in
 * `maximalToolRegistry.ts` is the every-block-on config.
 */
export function testConfig(overrides: Partial<ForgeConfig> = {}): ForgeConfig {
  const base = ForgeConfigSchema.parse({
    active_model: 'primary',
    models: [{ name: 'primary', gguf_path: '/primary.gguf' }],
    llama_server: { binary: 'llama-server' },
  });
  return { ...base, ...overrides };
}
