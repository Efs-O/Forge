import { describe, expect, it, vi } from 'vitest';
import { launchStartCommand } from '../../src/backend/externalServerProcess';
import { ModelServerStartError } from '../../src/backend/ModelServerStartError';
import type { ModelConfig } from '../../src/config/types';

const modelWith = (extra: Partial<ModelConfig>): ModelConfig =>
  ({
    name: 'strata',
    provider: 'openai-compatible',
    endpoint: 'http://127.0.0.1:8092',
    ...extra,
  }) as ModelConfig;

describe('launchStartCommand synchronous failures are start errors', () => {
  it('no start_command throws ModelServerStartError', () => {
    expect(() => launchStartCommand(vi.fn(), modelWith({}), vi.fn())).toThrow(
      ModelServerStartError,
    );
  });

  it('a {num_ctx} placeholder with no valid num_ctx throws ModelServerStartError', () => {
    const spawnImpl = vi.fn();
    const model = modelWith({ start_command: ['start-strata', '{num_ctx}'], num_ctx: 0 });
    expect(() => launchStartCommand(spawnImpl, model, vi.fn())).toThrow(ModelServerStartError);
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it('a spawn that throws synchronously throws ModelServerStartError with the cause text', () => {
    const spawnImpl = vi.fn(() => {
      throw new Error('EPERM: operation not permitted');
    });
    const model = modelWith({ start_command: ['start-strata'] });
    expect(() => launchStartCommand(spawnImpl, model, vi.fn())).toThrow(
      /Could not launch start command for "strata": .*EPERM/,
    );
    expect(() => launchStartCommand(spawnImpl, model, vi.fn())).toThrow(ModelServerStartError);
  });
});
