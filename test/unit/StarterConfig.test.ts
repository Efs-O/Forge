import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { ForgeConfigSchema } from '../../src/config/schema';
import {
  makeLlamaCppStarterConfig,
  makeOllamaStarterConfig,
  withCliAgents,
} from '../../src/config/StarterConfig';

describe('starter config generation', () => {
  it('generates a schema-valid multi-model llama.cpp config', () => {
    const config = makeLlamaCppStarterConfig(
      [
        {
          ggufPath: 'C:/models/a.gguf',
          modelName: 'a',
          suggestion: {
            family: 'unknown',
            suggestedName: 'a',
            numCtx: 16384,
            nBatch: 512,
            flashAttn: true,
            temperature: 0.7,
            topP: 0.9,
            topK: 40,
          },
        },
        {
          ggufPath: 'C:/models/b.gguf',
          modelName: 'b',
          suggestion: {
            family: 'unknown',
            suggestedName: 'b',
            numCtx: 32768,
            nBatch: 1024,
            flashAttn: false,
            temperature: 0.7,
            topP: 0.9,
            topK: 40,
          },
        },
      ],
      'llama-server',
    );
    expect(ForgeConfigSchema.parse(config).models).toHaveLength(2);
    expect(config.active_model).toBe('a');
    expect(config.defaults?.tool_groups).toBeUndefined();
    // A new install must not be able to sit on an unanswered card forever.
    expect(config.permissions?.approval_timeout_minutes).toBe(10);
  });

  it('generates a schema-valid multi-model Ollama config', () => {
    const config = makeOllamaStarterConfig('http://127.0.0.1:11434', ['qwen', 'llama']);
    expect(ForgeConfigSchema.parse(config).models).toHaveLength(2);
    expect(config.models[0]?.provider).toBe('ollama');
  });

  const suggestion = {
    family: 'unknown' as const,
    suggestedName: 'a',
    numCtx: 16384,
    nBatch: 512,
    flashAttn: true,
    temperature: 0.7,
    topP: 0.9,
    topK: 40,
  };
  const llama = () =>
    makeLlamaCppStarterConfig(
      [{ ggufPath: 'C:/models/a.gguf', modelName: 'a', suggestion }],
      'llama-server',
    );

  it('offloads every layer (999), never auto-fit (-1)', () => {
    // -1 is auto-fit on current llama.cpp: a silent CPU spill (LlamaServerArgs.ts).
    expect(llama().llama_server.n_gpu_layers).toBe(999);
  });

  it('adds the CLI agents found on PATH, by bare name', () => {
    const config = withCliAgents(llama(), { claude: true, codex: true });
    const cli = config.models.filter((m) => m.provider === 'cli');
    expect(cli).toEqual([
      { name: 'claude-code', provider: 'cli', cli: 'claude' },
      { name: 'codex', provider: 'cli', cli: 'codex' },
    ]);
    // A bare name resolves on PATH at spawn; an absolute path breaks on upgrade.
    for (const model of cli) expect(model.cli).not.toMatch(/[\\/]/);
    expect(config.active_model).toBe('a');
    expect(ForgeConfigSchema.parse(config).models).toHaveLength(3);
  });

  it('adds only what was found, and nothing when neither is installed', () => {
    const names = (found: { claude: boolean; codex: boolean }) =>
      withCliAgents(makeOllamaStarterConfig('http://127.0.0.1:11434', ['m']), found).models.map(
        (m) => m.name,
      );
    expect(names({ claude: false, codex: true })).toEqual(['m', 'codex']);
    expect(names({ claude: false, codex: false })).toEqual(['m']);
  });

  // The wizard and the copy-ready templates are two routes to one setup; a
  // new install must get the tested agent settings whichever route it takes.
  it('gives every starter, wizard or template, the same tested agent setup', () => {
    const wizard = makeOllamaStarterConfig('http://127.0.0.1:11434', ['m']);
    const pick = (c: Record<string, unknown>) => ({
      forge_instructions: c['forge_instructions'],
      auto_compact: c['auto_compact'],
      elapsed_time_note: c['elapsed_time_note'],
      defaults: c['defaults'],
    });
    expect(wizard.auto_compact).toEqual({ enabled: true, at: 0.85, resume: true });
    expect(wizard.forge_instructions).toEqual({ auto_create: true });
    // The check-in ships on whichever route a new install takes; see the test
    // below for the number.
    expect(wizard.elapsed_time_note).toEqual({ after_minutes: 60 });
    // The built-in template carries the agent rules; a starter adds none.
    expect(wizard.defaults?.system_prompt).toBeUndefined();
    const dir = path.join(__dirname, '../../config/starter');
    for (const file of ['llama-cpp.yaml', 'ollama.yaml', 'openai-compatible.yaml']) {
      const template = parseYaml(fs.readFileSync(path.join(dir, file), 'utf8')) as Record<
        string,
        unknown
      >;
      const parsed = pick(template);
      expect(parsed, file).toEqual(pick(wizard as unknown as Record<string, unknown>));
      // The 0.17.5 blocks, plus `permissions` now that the wizard fills that
      // block through its own schema: the wizard spells out schema defaults the
      // templates leave implicit, so both sides are compared after parsing.
      const full = ForgeConfigSchema.parse(template);
      const wizardFull = ForgeConfigSchema.parse(wizard);
      for (const key of ['control_server', 'agent_bus', 'remote', 'jobs', 'permissions'] as const) {
        expect(full[key], `${file} ${key}`).toEqual(wizardFull[key]);
      }
    }
  });

  it('ships the elapsed-time check-in at 60 minutes, live in every starter and the example', () => {
    // `set_checkin` and the long-task note are both gated by this block
    // (`src/agent/elapsedTimeNote.ts`, `setCheckinTool.ts:88`), so the block is
    // the switch: no block, no tool, no note. Reading it back out of the YAML
    // rather than a typed list also proves the line is live, not commented —
    // a commented key would parse to `undefined`.
    const dir = path.join(__dirname, '../../config');
    for (const file of [
      'starter/llama-cpp.yaml',
      'starter/ollama.yaml',
      'starter/openai-compatible.yaml',
      'config.example.yaml',
    ]) {
      const parsed = parseYaml(fs.readFileSync(path.join(dir, file), 'utf8')) as {
        elapsed_time_note?: { after_minutes?: number };
      };
      expect(parsed.elapsed_time_note, file).toEqual({ after_minutes: 60 });
    }
  });

  it('keeps the shipped example free of the retired default prompt and profile', () => {
    const retiredProfile = ['au', 'dit'].join('');
    const example = parseYaml(
      fs.readFileSync(path.join(__dirname, '../../config/config.example.yaml'), 'utf8'),
    ) as {
      defaults?: Record<string, unknown>;
      profiles?: Record<string, unknown>;
      models?: Array<{ profiles?: string[] }>;
    };
    expect(example.defaults?.['system_prompt']).toBeUndefined();
    expect(Object.keys(example.profiles ?? {})).not.toContain(retiredProfile);
    expect(example.models?.flatMap((model) => model.profiles ?? [])).not.toContain(retiredProfile);
  });

  it('gives llama.cpp models their family sampling on top of the defaults', () => {
    const config = makeLlamaCppStarterConfig(
      [
        {
          ggufPath: 'C:/models/q.gguf',
          modelName: 'q',
          suggestion: {
            family: 'qwen3',
            suggestedName: 'q',
            numCtx: 98304,
            nBatch: 1024,
            flashAttn: true,
            temperature: 0.6,
            topP: 0.95,
            topK: 20,
          },
        },
      ],
      'C:/llama/llama-server.exe',
    );
    expect(config.models[0]?.sampling).toEqual({ temperature: 0.6, top_p: 0.95, top_k: 20 });
    expect(ForgeConfigSchema.parse(config).defaults?.sampling?.max_tokens).toBe(200000);
  });
});
