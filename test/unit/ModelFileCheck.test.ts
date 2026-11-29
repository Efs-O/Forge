/**
 * Report §21.1 item 4: `message_chat action=new model:<name>` must refuse a
 * configured model whose own files are gone, instead of opening a chat that
 * reports `running` and then dies with no reason. `exists` is injected so the
 * test never touches a real drive, and the entry is read through the canonical
 * resolver, so a model that inherits `gguf_path` from a group is checked too.
 */
import { describe, expect, it } from 'vitest';
import { firstMissingModelFile } from '../../src/config/modelFileCheck';
import type { ForgeConfig } from '../../src/config/types';

const config = {
  models: [
    { name: 'local-gguf', provider: 'llama.cpp', gguf_path: 'N:/models/a.gguf' },
    {
      name: 'served-by-launcher',
      provider: 'openai-compatible',
      endpoint: 'http://127.0.0.1:8092',
      engine: 'served-by-launcher-engine',
    },
    { name: 'cloud', provider: 'openai-compatible', endpoint: 'https://api.example' },
  ],
  engines: {
    'served-by-launcher-engine': {
      start_command: ['wscript.exe', 'N:/Strata/start-served.vbs'],
      stop_command: ['cmd.exe', '/c', 'N:/Strata/stop-served.bat'],
    },
  },
  groups: {
    local: { provider: 'llama.cpp' },
  },
} as unknown as ForgeConfig;

describe('firstMissingModelFile', () => {
  it('names the launcher path a model engine requires and that is missing', () => {
    const missing = firstMissingModelFile(
      config,
      'served-by-launcher',
      (file) => file !== 'N:/Strata/start-served.vbs',
    );
    expect(missing).toEqual({
      field: 'start/stop command',
      file: 'N:/Strata/start-served.vbs',
    });
  });

  it('names a missing gguf_path', () => {
    expect(
      firstMissingModelFile(config, 'local-gguf', (file) => file !== 'N:/models/a.gguf'),
    ).toEqual({ field: 'gguf_path', file: 'N:/models/a.gguf' });
  });

  it('checks a model that inherits its provider from a group', () => {
    // `GroupSchema` supplies only `provider`, `endpoint` and `token_count`
    // (`modelSchema.ts:248`), so a group cannot carry a path. What the resolver
    // matters for is that reading the merged entry still reaches the model's own
    // `gguf_path` — reading the raw entry with a group pointer on it would not.
    const grouped = {
      ...config,
      groups: { ...config.groups, served: { provider: 'openai-compatible' } },
      models: [
        ...config.models,
        { name: 'grouped', group: 'served', gguf_path: 'N:/models/group-b.gguf' },
      ],
    } as unknown as ForgeConfig;
    expect(
      firstMissingModelFile(grouped, 'grouped', (file) => file !== 'N:/models/group-b.gguf'),
    ).toEqual({ field: 'gguf_path', file: 'N:/models/group-b.gguf' });
  });

  it('names a launcher whose extension is a script or an executable', () => {
    // A served model is commonly started by a python or exe launcher, not only a
    // .vbs/.bat, so the extension must not be a short whitelist.
    const pythonLauncher = {
      ...config,
      models: [
        ...config.models,
        {
          name: 'py-served',
          provider: 'openai-compatible',
          endpoint: 'http://127.0.0.1:8094',
          engine: 'py-engine',
        },
      ],
      engines: {
        ...config.engines,
        'py-engine': { start_command: ['python.exe', 'N:/missing/server.py'] },
      },
    } as unknown as ForgeConfig;
    expect(firstMissingModelFile(pythonLauncher, 'py-served', () => false)).toEqual({
      field: 'start/stop command',
      file: 'N:/missing/server.py',
    });
    const exeLauncher = {
      ...pythonLauncher,
      engines: {
        ...pythonLauncher.engines,
        'py-engine': { start_command: ['N:/missing/server.exe', '--port', '8095'] },
      },
    } as unknown as ForgeConfig;
    expect(firstMissingModelFile(exeLauncher, 'py-served', () => false)).toEqual({
      field: 'start/stop command',
      file: 'N:/missing/server.exe',
    });
  });

  it('names a model-level launcher that overrides its engine', () => {
    // `applyEngine` keeps a model's own `start_command` ahead of the engine's
    // (`ConfigResolver.ts:237`), so the check must see the override: a config
    // mid-migration still carries its own exec fields.
    const overridden = {
      ...config,
      models: [
        ...config.models,
        {
          name: 'own-launcher',
          provider: 'openai-compatible',
          endpoint: 'http://127.0.0.1:8093',
          engine: 'served-by-launcher-engine',
          start_command: ['wscript.exe', 'N:/Strata/start-own.vbs'],
        },
      ],
    } as unknown as ForgeConfig;
    expect(firstMissingModelFile(overridden, 'own-launcher', () => false)).toEqual({
      field: 'start/stop command',
      file: 'N:/Strata/start-own.vbs',
    });
  });

  it('says nothing when every named path exists', () => {
    expect(firstMissingModelFile(config, 'served-by-launcher', () => true)).toBeUndefined();
  });

  it('says nothing for a model that names no file', () => {
    expect(firstMissingModelFile(config, 'cloud', () => false)).toBeUndefined();
  });

  it('says nothing for a name that is not a model entry', () => {
    expect(firstMissingModelFile(config, undefined, () => false)).toBeUndefined();
    expect(firstMissingModelFile(config, 'no-such-model', () => false)).toBeUndefined();
  });

  it('does not treat a bare program name as a file', () => {
    const noEngineFolder = {
      ...config,
      engines: { 'served-by-launcher-engine': { start_command: ['cmd.exe', '/c', 'x'] } },
    } as unknown as ForgeConfig;
    expect(
      firstMissingModelFile(noEngineFolder, 'served-by-launcher', () => false),
    ).toBeUndefined();
  });
});
