import { describe, expect, it } from 'vitest';
import { describeStartupFailure } from '../../src/backend/serverDiagnostics';

describe('describeStartupFailure', () => {
  it('names the VRAM settings when the model does not fit', () => {
    for (const tail of [
      'ggml_backend_cuda_buffer_type_alloc_buffer: allocating 9000 MiB on device 0: cudaMalloc failed: out of memory',
      'llama_model_load: error loading model: unable to allocate CUDA0 buffer',
      'ggml_vulkan: failed to allocate device memory',
    ]) {
      const message = describeStartupFailure(tail);
      expect(message).toContain('n_gpu_layers');
      expect(message).toContain('num_ctx');
    }
  });

  it('passes any other cause through, keeping the end where llama.cpp puts it', () => {
    const tail = `${'x'.repeat(500)} error: unknown argument: --bogus`;
    const message = describeStartupFailure(tail);
    expect(message).toContain('unknown argument: --bogus');
    expect(message).not.toContain('n_gpu_layers');
    expect(message.length).toBeLessThan(320);
  });

  it('adds nothing when stderr was empty', () => {
    expect(describeStartupFailure('  ')).toBe('');
  });

  it('does not read a memory word inside a path as out-of-memory', () => {
    expect(describeStartupFailure('failed to open C:/models/memory-allocate.gguf')).not.toContain(
      'n_gpu_layers',
    );
  });
});

describe('describeStartupFailure — wrong llama.cpp binary', () => {
  const GUIDANCE =
    'Forge needs the standalone `llama-server` executable. Point `llama_server.binary` ' +
    'in config.yaml to the path of `llama-server.exe` (or `llama-server` on Linux/macOS).';

  it('names the picked file when a plain llama.exe got the -m flag', () => {
    const message = describeStartupFailure(
      "error: unknown command '-m'",
      'C:\\Programs\\llama\\llama.exe',
    );
    expect(message).toBe(` — wrong binary (llama.exe): ${GUIDANCE}`);
  });

  it('reads the file name off a POSIX path and past a trailing separator', () => {
    expect(describeStartupFailure('error: unknown command "-m"', '/opt/llama/bin/llama')).toBe(
      ` — wrong binary (llama): ${GUIDANCE}`,
    );
    expect(describeStartupFailure('error: unknown command -m', 'C:\\Programs\\llama\\')).toBe(
      ` — wrong binary (llama): ${GUIDANCE}`,
    );
  });

  it('still guides when the configured path is not known', () => {
    const message = describeStartupFailure("error: unknown command '-m'");
    expect(message).toBe(` — wrong binary: ${GUIDANCE}`);
  });

  it('recognizes the server flags a tool binary rejects', () => {
    for (const tail of [
      'error: invalid argument: --port',
      'error: unknown option: --host',
      "unknown argument '--host'",
    ]) {
      expect(describeStartupFailure(tail, 'C:\\Programs\\llama\\llama.exe')).toBe(
        ` — wrong binary (llama.exe): ${GUIDANCE}`,
      );
    }
  });

  it('lets a malformed flag value pass through raw', () => {
    for (const tail of [
      'error: invalid argument: --port abc',
      'error: invalid argument: --host 999.1.1.1',
      'error: unknown argument: --port=8080',
    ]) {
      const message = describeStartupFailure(tail, 'C:\\Programs\\llama\\llama.exe');
      expect(message, tail).toBe(` — ${tail}`);
      expect(message).not.toContain('wrong binary');
    }
  });

  it('lets out-of-memory win even when a wrong-binary phrase is in the same tail', () => {
    const message = describeStartupFailure(
      "cudaMalloc failed: out of memory; later error: unknown command '-m'",
      'C:\\Programs\\llama\\llama.exe',
    );
    expect(message).toContain('n_gpu_layers');
    expect(message).not.toContain('wrong binary');
  });

  it('does not read an unrelated flag, a missing file, or OOM as wrong binary', () => {
    const bogus = describeStartupFailure(
      'error: unknown argument: --bogus',
      'C:\\Programs\\llama\\llama.exe',
    );
    expect(bogus).toContain('unknown argument: --bogus');
    expect(bogus).not.toContain('wrong binary');
    const fileOpen = describeStartupFailure(
      'failed to open C:/models/nope.gguf',
      'C:\\Programs\\llama\\llama.exe',
    );
    expect(fileOpen).toContain('failed to open');
    expect(fileOpen).not.toContain('wrong binary');
    const oom = describeStartupFailure(
      'cudaMalloc failed: out of memory',
      'C:\\Programs\\llama\\llama.exe',
    );
    expect(oom).toContain('n_gpu_layers');
    expect(oom).not.toContain('wrong binary');
  });
});
