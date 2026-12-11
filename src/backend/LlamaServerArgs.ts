import type { ModelConfig, LlamaServerConfig } from '../config/types';
import { forbiddenLlamaExtraArg, llamaExtraArgsRefusal } from '../config/llamaExtraArgsGuard';
import { DEFAULT_LLAMA_CTX, DEFAULT_LLAMA_PARALLEL } from '../util/contextBudget';

function normalizeCacheType(value: number | string): string {
  if (typeof value === 'string') return value;

  switch (value) {
    case 0:
      return 'f32';
    case 1:
      return 'f16';
    case 8:
      return 'q8_0';
    default:
      return String(value);
  }
}

function appendOptionalLlamaArgs(
  args: string[],
  model: ModelConfig,
  server: LlamaServerConfig,
): void {
  if (server.extra_llama_server_args) args.push(...server.extra_llama_server_args);
  if (server.n_threads && server.n_threads > 0) {
    args.push('--threads', String(server.n_threads));
  }
  if (server.n_threads_batch && server.n_threads_batch > 0) {
    args.push('--threads-batch', String(server.n_threads_batch));
  }
  if (model.mmproj_path) args.push('--mmproj', model.mmproj_path);
  if (model.extra_llama_server_args) args.push(...model.extra_llama_server_args);
}

/**
 * TS port of llamabridge continue_llamacpp_bridge/llama_server.py _compose_cmd.
 * Composes the argv array for child_process.spawn — never a shell string.
 */
export function composeLlamaServerArgs(
  _binary: string,
  model: ModelConfig,
  server: LlamaServerConfig,
  host: string,
  port: number,
): string[] {
  if (!model.gguf_path) {
    throw new Error(`Model "${model.name}" is missing gguf_path for llama.cpp`);
  }
  // Defense in depth for the schema rule in `llamaExtraArgsGuard.ts`: a model
  // that reaches this composer by any route still cannot start a server whose
  // bind, weights or slot sizing disagree with what Forge budgeted. Only the
  // model's own list is checked — `server.extra_llama_server_args` is the
  // owner's `policy.yaml` block, and a raw flag there is theirs on purpose.
  if (model.extra_llama_server_args) {
    const refused = forbiddenLlamaExtraArg(model.extra_llama_server_args);
    if (refused !== undefined) {
      throw new Error(`Forge: model "${model.name}": ${llamaExtraArgsRefusal(refused)}`);
    }
  }
  const args: string[] = ['-m', model.gguf_path, '--host', host, '--port', String(port), '--jinja'];
  args.push('--metrics');

  // 999 ("every layer"), not -1. `-ngl -1` used to mean "all layers"; on current
  // llama.cpp (b10430+) it means AUTO-FIT, which keeps a ~1024 MiB margin and
  // strands the overflow on the CPU as tensor overrides. That is a silent
  // slowdown — measured 26 t/s -> 12 t/s on a hybrid model where one CPU layer
  // disabled the fused kernel model-wide. An explicit count also switches
  // auto-fit off entirely, so num_ctx budgets stay under the config's control.
  // Set `n_gpu_layers` per model (or `llama_server.n_gpu_layers`) to offload less.
  const gpuLayers = model.n_gpu_layers ?? server.n_gpu_layers ?? 999;
  args.push('--n-gpu-layers', String(gpuLayers));

  const ctx = model.num_ctx ?? server.default_num_ctx ?? DEFAULT_LLAMA_CTX;
  args.push('--ctx-size', String(ctx));

  const batch = model.n_batch ?? server.n_batch ?? 512;
  args.push('--batch-size', String(batch));

  // Default to 4 concurrent slots so a single shared model load can serve a
  // small worker fleet (e.g. parallel subagents) without spawning extra servers.
  // NOTE: --ctx-size below is the TOTAL context split across these slots, so each
  // slot gets ctx / n_parallel — size default_num_ctx/num_ctx accordingly
  // (per-worker-ctx × n_parallel).
  const parallel = model.n_parallel ?? server.n_parallel ?? DEFAULT_LLAMA_PARALLEL;
  args.push('--parallel', String(parallel));

  const typeK = model.type_k ?? server.type_k ?? 8;
  const typeV = model.type_v ?? server.type_v ?? 8;
  args.push('--cache-type-k', normalizeCacheType(typeK));
  args.push('--cache-type-v', normalizeCacheType(typeV));

  const flash = model.flash_attn ?? server.flash_attn_default ?? true;
  args.push('--flash-attn', flash ? 'on' : 'off');

  appendOptionalLlamaArgs(args, model, server);

  const metricsFlags = args.filter((arg) => arg === '--metrics').length;
  if (metricsFlags > 1) {
    let kept = false;
    return args.filter((arg) => {
      if (arg !== '--metrics') return true;
      if (kept) return false;
      kept = true;
      return true;
    });
  }

  return args;
}
