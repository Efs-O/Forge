import { describe, expect, it } from 'vitest';
import { assertModelFilesExist } from '../../src/backend/modelFileChecks';
import { ModelServerStartError } from '../../src/backend/ModelServerStartError';
import type { ModelConfig } from '../../src/config/types';

describe('assertModelFilesExist', () => {
  it('a model file missing on disk is a start error, so the retry loop stops', () => {
    const model = {
      name: 'qwen',
      provider: 'llama.cpp',
      gguf_path: 'N:/no-such-dir/forge-missing-model.gguf',
    } as ModelConfig;
    expect(() => assertModelFilesExist(model)).toThrow(/gguf_path not found on disk/);
    expect(() => assertModelFilesExist(model)).toThrow(ModelServerStartError);
  });
});
