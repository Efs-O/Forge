import { describe, expect, it } from 'vitest';
import type { ForgeConfig, ModelConfig } from '../../src/config/types';
import {
  findIndistinguishableEngines,
  indistinguishableEnginesWarning,
} from '../../src/config/sharedEndpointEngines';

function entry(name: string, start: string, fields: Partial<ModelConfig> = {}): ModelConfig {
  return {
    name,
    provider: 'openai-compatible',
    endpoint: 'http://127.0.0.1:8091',
    unload_path: '/unload',
    start_command: [start],
    ...fields,
  } as ModelConfig;
}

function config(models: ModelConfig[]): ForgeConfig {
  return {
    models,
    active_model: models[0]?.name ?? null,
    llama_server: { port: 9100 },
  } as ForgeConfig;
}

describe('findIndistinguishableEngines', () => {
  it('flags two engines on one port that report the same model', () => {
    const pairs = findIndistinguishableEngines(
      config([
        entry('multi-mtp', 'start-mtp', { model: 'flashnext' }),
        entry('multi df2', 'start-df2', { model: 'flashnext' }),
      ]),
    );
    expect(pairs).toEqual([
      { endpoint: 'http://127.0.0.1:8091', first: 'multi-mtp', second: 'multi df2' },
    ]);
    expect(indistinguishableEnginesWarning(pairs)).toBe(
      'Forge: "multi-mtp" and "multi df2" on http://127.0.0.1:8091 run different engines that ' +
        'report the same model, so Forge cannot tell which one is serving and may keep the wrong ' +
        'one running when you switch. Give each engine its own port, or stop the running one ' +
        'before you switch.',
    );
  });

  it('flags them when either entry leaves the model id unset, and ignores a trailing slash', () => {
    const pairs = findIndistinguishableEngines(
      config([
        entry('a', 'start-a', { model: 'flashnext' }),
        entry('b', 'start-b', { endpoint: 'http://127.0.0.1:8091/' }),
      ]),
    );
    expect(pairs.map((p) => [p.first, p.second])).toEqual([['a', 'b']]);
  });

  it('allows engines on one port that report different models (Forge tells them apart)', () => {
    const pairs = findIndistinguishableEngines(
      config([entry('a', 'start-a', { model: 'm-a' }), entry('b', 'start-b', { model: 'm-b' })]),
    );
    expect(pairs).toEqual([]);
    expect(indistinguishableEnginesWarning(pairs)).toBeUndefined();
  });

  it('allows two entries that share one engine (two profiles of the same server)', () => {
    expect(
      findIndistinguishableEngines(
        config([
          entry('fast', 'start-x', { model: 'm' }),
          entry('slow', 'start-x', { model: 'm' }),
        ]),
      ),
    ).toEqual([]);
  });

  it('allows engines on different ports and entries Forge does not start', () => {
    expect(
      findIndistinguishableEngines(
        config([
          entry('a', 'start-a', { model: 'm' }),
          entry('b', 'start-b', { model: 'm', endpoint: 'http://127.0.0.1:8092' }),
          entry('c', 'unused', { model: 'm', start_command: undefined }),
        ]),
      ),
    ).toEqual([]);
  });
});
