import { describe, expect, it } from 'vitest';
import {
  forbiddenLlamaExtraArg,
  llamaExtraArgsRefusal,
} from '../../src/config/llamaExtraArgsGuard';
import { ForgeConfigSchema, LlamaServerConfigSchema } from '../../src/config/schema';
import { composeLlamaServerArgs } from '../../src/backend/LlamaServerArgs';
import type { LlamaServerConfig, ModelConfig } from '../../src/config/types';

/**
 * Plan §3.3: `extra_llama_server_args` in `config.yaml` is a raw argv list in the
 * file an agent may edit, so a flag that rebinds the server, swaps the weights
 * Forge is loading, or re-sizes every slot has to be refused — otherwise one
 * edited line moves the model off its port, or loads a different file than the
 * entry, its context budget and its engine were sized for.
 *
 * The flag list was read off `llama-server --help` from the build this repo ships
 * (b12803), so every name below is a real one. Matching is exact per flag, so the
 * speculative-decoding family an owner already uses stays allowed.
 */

/** Every flag plan §3.3 names, in the four groups the guard documents. */
const FORBIDDEN = [
  // bind / auth / TLS / RPC
  '--host',
  '--port',
  '--api-key',
  '--api-key-file',
  '--ssl-key-file',
  '--ssl-cert-file',
  '--rpc',
  // model swap / remote download / LoRA / mmproj / alias / router
  '-m',
  '--model',
  '-mu',
  '--model-url',
  '-dr',
  '--docker-repo',
  '-hf',
  '-hfr',
  '--hf-repo',
  '-hff',
  '--hf-file',
  '-hft',
  '--hf-token',
  '--models-dir',
  '--models-preset',
  '--lora',
  '--lora-scaled',
  '--lora-init-without-apply',
  '-mm',
  '--mmproj',
  '-mmu',
  '--mmproj-url',
  '-a',
  '--alias',
  '--embd-gemma-default',
  // static file server / MCP / UI / template / slot-save / mode switches
  '--path',
  '--mcp-servers-config',
  '--ui-config-file',
  '--webui-config-file',
  '--slot-save-path',
  '--chat-template',
  '--chat-template-file',
  '--embedding',
  '--embeddings',
  '--rerank',
  '--reranking',
  // Forge-managed slot/memory arithmetic
  '-c',
  '--ctx-size',
  '-np',
  '--parallel',
  '-ngl',
  '--gpu-layers',
  '--n-gpu-layers',
  '-b',
  '--batch-size',
  // Forge-managed attention, KV cache type and template engine, including the
  // short spellings llama.cpp answers to (BL-085).
  '--flash-attn',
  '-fa',
  '--cache-type-k',
  '-ctk',
  '--cache-type-v',
  '-ctv',
  '--jinja',
  '--no-jinja',
];

/** Tuning flags that must keep working, including the ones that merely LOOK like
 *  a forbidden name: `--model-draft` is not `--model`, `--mmproj-device` is not
 *  `--mmproj`, `--no-host` is not `--host`. */
const ALLOWED = [
  '--model-draft',
  '--spec-type',
  '--spec-draft-n-max',
  '--spec-draft-ngl',
  '--spec-draft-type-k',
  '--spec-draft-type-v',
  '--no-host',
  '--cache-reuse',
  '--temp',
  '--top-p',
  '--device',
  '--split-mode',
  '--tensor-split',
  '--ubatch-size',
  '--mmproj-device',
  '--threads',
  '--threads-batch',
  '--reasoning-budget',
  '--checkpoint-min-step',
  '--ctx-checkpoints',
  '--verbose',
  '--metrics',
  // The speculative-decoding cache types are a different flag from -ctk/-ctv, and
  // whole-token matching must keep them through (BL-085).
  '-ctkd',
  '-ctvd',
];

function modelConfig(extra: string[]): Record<string, unknown> {
  return {
    active_model: 'm',
    models: [
      {
        name: 'm',
        provider: 'llama.cpp',
        gguf_path: 'N:/models/m.gguf',
        extra_llama_server_args: extra,
      },
    ],
    llama_server: { binary: 'llama-server' },
  };
}

function groupConfig(extra: string[]): Record<string, unknown> {
  return {
    active_model: 'm',
    models: [{ name: 'm', provider: 'llama.cpp', gguf_path: 'N:/models/m.gguf', group: 'g' }],
    groups: { g: { spawn: { extra_llama_server_args: extra } } },
    llama_server: { binary: 'llama-server' },
  };
}

function spawnProfileConfig(extra: string[]): Record<string, unknown> {
  return {
    active_model: 'm',
    models: [
      {
        name: 'm',
        provider: 'llama.cpp',
        gguf_path: 'N:/models/m.gguf',
        spawn_profiles: { solo: { extra_llama_server_args: extra } },
      },
    ],
    llama_server: { binary: 'llama-server' },
  };
}

const server: LlamaServerConfig = { binary: 'llama-server' };
const baseModel: ModelConfig = { name: 'm', gguf_path: 'N:/models/m.gguf' };

describe('extra_llama_server_args flag guard (plan §3.3)', () => {
  it.each(FORBIDDEN)('refuses %s', (flag) => {
    expect(forbiddenLlamaExtraArg([flag, 'value'])).toBe(flag);
  });

  it.each(FORBIDDEN)('refuses %s in the --flag=value spelling', (flag) => {
    const token = `${flag}=1`;
    expect(forbiddenLlamaExtraArg(['--metrics', token])).toBe(token);
  });

  it.each(FORBIDDEN)('refuses %s whatever its case', (flag) => {
    const token = flag.toUpperCase();
    expect(forbiddenLlamaExtraArg([token])).toBe(token);
  });

  it.each(ALLOWED)('allows %s', (flag) => {
    expect(forbiddenLlamaExtraArg([flag, 'value'])).toBeUndefined();
  });

  it('does not mistake a value for a flag', () => {
    // `--tensor-split 1,1` and `--model-draft <path>`: the second token belongs to
    // the flag before it, so only the flag itself is ever judged.
    expect(forbiddenLlamaExtraArg(['--model-draft', 'N:/draft.gguf'])).toBeUndefined();
    expect(forbiddenLlamaExtraArg(['--tensor-split', '1,1'])).toBeUndefined();
  });

  it('names the flag and where it may still go', () => {
    const text = llamaExtraArgsRefusal('--port');
    expect(text).toContain('"--port"');
    expect(text).toContain('policy.yaml');
  });

  it('points at the typed field for the slot-sizing flags', () => {
    const text = llamaExtraArgsRefusal('-c');
    expect(text).toContain('num_ctx');
    expect(text).toContain('n_parallel');
  });
});

describe('the guard is wired into the config.yaml side of the schema', () => {
  it('refuses a forbidden flag on a model', () => {
    const result = ForgeConfigSchema.safeParse(modelConfig(['--verbose', '--ctx-size', '8192']));
    expect(result.success).toBe(false);
    const issues = result.success ? [] : result.error.issues;
    expect(issues.map((issue) => issue.path.join('.')).join(' ')).toContain(
      'models.0.extra_llama_server_args',
    );
    expect(issues[0]?.message).toContain('--ctx-size');
  });

  it('refuses a forbidden flag in a shared group spawn', () => {
    expect(ForgeConfigSchema.safeParse(groupConfig(['--host', '0.0.0.0'])).success).toBe(false);
  });

  it('refuses a forbidden flag in a model spawn block and a spawn profile', () => {
    expect(
      ForgeConfigSchema.safeParse({
        ...modelConfig([]),
        models: [
          {
            name: 'm',
            provider: 'llama.cpp',
            gguf_path: 'N:/models/m.gguf',
            spawn: { extra_llama_server_args: ['-np', '4'] },
          },
        ],
      }).success,
    ).toBe(false);
    expect(ForgeConfigSchema.safeParse(spawnProfileConfig(['-b', '512'])).success).toBe(false);
  });

  it('accepts the tuning list a real config carries', () => {
    const parsed = ForgeConfigSchema.safeParse(
      modelConfig([
        '--reasoning-budget',
        '3072',
        '--model-draft',
        'N:/draft.gguf',
        '--spec-type',
        'draft-mtp',
        '--spec-draft-n-max',
        '1',
        '--checkpoint-min-step',
        '1024',
      ]),
    );
    expect(parsed.success).toBe(true);
  });

  it('leaves the owner-only llama_server block in policy.yaml unguarded', () => {
    // `llama_server` is not agent-editable, so a raw bind or model flag there is a
    // decision the owner made on purpose — this is the one list Forge does not guard.
    expect(
      LlamaServerConfigSchema.safeParse({
        binary: 'llama-server',
        extra_llama_server_args: ['--host', '0.0.0.0', '--port=8080', '-m', 'other.gguf'],
      }).success,
    ).toBe(true);
  });
});

describe('composeLlamaServerArgs refuses a forbidden model flag (defense in depth)', () => {
  it('throws naming the model and the flag', () => {
    expect(() =>
      composeLlamaServerArgs(
        'llama-server',
        { ...baseModel, extra_llama_server_args: ['--verbose', '--ctx-size', '8192'] },
        server,
        '127.0.0.1',
        8080,
      ),
    ).toThrow(/model "m".*"--ctx-size"/);
  });

  it('still lets the owner-only server list carry a forbidden flag', () => {
    const args = composeLlamaServerArgs(
      'llama-server',
      baseModel,
      { ...server, extra_llama_server_args: ['--api-key', 'secret'] },
      '127.0.0.1',
      8080,
    );
    expect(args).toContain('--api-key');
    expect(args).toContain('secret');
  });

  it('passes an allowed tuning flag through verbatim', () => {
    const args = composeLlamaServerArgs(
      'llama-server',
      { ...baseModel, extra_llama_server_args: ['--model-draft', 'N:/draft.gguf'] },
      server,
      '127.0.0.1',
      8080,
    );
    expect(args).toContain('--model-draft');
    expect(args).toContain('N:/draft.gguf');
  });
});
