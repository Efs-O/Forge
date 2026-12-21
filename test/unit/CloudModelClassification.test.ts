import { describe, expect, it } from 'vitest';
import type { CloudClassifiedModel } from '../../src/llm/ModelRouteClassifier';
import { isCloudModel } from '../../src/llm/ModelRouteClassifier';
import { mergeGroupsIntoModel } from '../../src/config/ConfigResolver';
import { testConfig } from '../support/configFixture';

describe('isCloudModel: cloud', () => {
  it.each<[string, CloudClassifiedModel]>([
    ['an OpenRouter model', { name: 'm', provider: 'openrouter' }],
    ['an OpenAI model', { name: 'm', provider: 'openai' }],
    [
      'an openai-compatible endpoint on a public host',
      { name: 'm', provider: 'openai-compatible', endpoint: 'https://api.example.com/v1' },
    ],
    [
      'an openai-compatible address just outside the tailnet block (100.128.0.1)',
      { name: 'm', provider: 'openai-compatible', endpoint: 'http://100.128.0.1:8000/v1' },
    ],
    ['an Ollama cloud model by :cloud name', { name: 'kimi-k2:cloud', provider: 'ollama' }],
    [
      'an Ollama cloud model by -cloud name, even on the local daemon',
      { name: 'gpt-oss-cloud', provider: 'ollama', endpoint: 'http://localhost:11434' },
    ],
  ])('is true for %s', (_label, model) => {
    expect(isCloudModel(model)).toBe(true);
  });
});

const RUNS_HERE: ReadonlyArray<[string, CloudClassifiedModel]> = [
  [
    'an engine-backed entry with no unload_path on the model',
    {
      name: 'm',
      provider: 'openai-compatible',
      engine: 'strata',
      endpoint: 'https://api.example.com/v1',
    },
  ],
  [
    'an entry carrying its own start_command',
    {
      name: 'm',
      provider: 'openai-compatible',
      start_command: ['strata', 'serve'],
      endpoint: 'https://api.example.com/v1',
    },
  ],
  [
    'a managed Strata engine (unload_path set)',
    {
      name: 'm',
      provider: 'openai-compatible',
      unload_path: '/v1/models/unload',
      endpoint: 'https://api.example.com/v1',
    },
  ],
  [
    'a desktop model reached through remote_start',
    { name: 'm', provider: 'openrouter', remote_start: { starter: 'desktop-start', model: 'm' } },
  ],
  [
    'an openai-compatible entry on 127.0.0.1',
    { name: 'qwen-3.8-27b', provider: 'openai-compatible', endpoint: 'http://127.0.0.1:8084/v1' },
  ],
  [
    'an openai-compatible entry on localhost',
    { name: 'm', provider: 'openai-compatible', endpoint: 'http://localhost:8080/v1' },
  ],
  [
    'an openai-compatible entry on IPv6 loopback',
    { name: 'm', provider: 'openai-compatible', endpoint: 'http://[::1]:8080/v1' },
  ],
  [
    'an openai-compatible entry on a tailnet (100.64/10) address',
    { name: 'm', provider: 'openai-compatible', endpoint: 'http://100.64.0.10:8091/v1' },
  ],
  [
    'an openai-compatible entry on a LAN address (192.168/16)',
    { name: 'm', provider: 'openai-compatible', endpoint: 'http://192.168.1.70:8091/v1' },
  ],
  [
    'an openai-compatible entry on a 10/8 address',
    { name: 'm', provider: 'openai-compatible', endpoint: 'http://10.0.0.5:8091/v1' },
  ],
  [
    'an openai-compatible entry on a 172.16/12 address',
    { name: 'm', provider: 'openai-compatible', endpoint: 'http://172.20.1.1:8091/v1' },
  ],
  [
    'an openai-compatible entry on a .local name',
    { name: 'm', provider: 'openai-compatible', endpoint: 'http://gpu-box.local:8091/v1' },
  ],
  ['a local llama.cpp model', { name: 'm', provider: 'llama.cpp' }],
  [
    'a local Ollama model',
    { name: 'qwen3:8b', provider: 'ollama', endpoint: 'http://localhost:11434' },
  ],
];

describe('isCloudModel: runs here', () => {
  it.each(RUNS_HERE)('is false for %s', (_label, model) => {
    expect(isCloudModel(model)).toBe(false);
  });
});

describe('isCloudModel: an engine-resolved entry', () => {
  it('is local when the engine supplies the unload path and the model has none of its own', () => {
    const config = testConfig({
      engines: { strata: { unload_path: '/v1/models/unload', stop_command: ['strata', 'stop'] } },
      models: [
        {
          name: 'qwen-engine',
          provider: 'openai-compatible',
          endpoint: 'https://api.example.com/v1',
          engine: 'strata',
        },
      ],
    });
    const entry = config.models.find((model) => model.name === 'qwen-engine');
    expect(entry).toBeDefined();
    if (!entry) return;
    const resolved = mergeGroupsIntoModel(config, entry);
    expect(resolved.unload_path).toBe('/v1/models/unload');
    expect(isCloudModel(resolved)).toBe(false);
  });
});
