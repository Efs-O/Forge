import { z } from 'zod';

/**
 * `extra_llama_server_args:` — the escape hatch for llama.cpp tuning flags Forge
 * has no typed field for. It lives in `config.yaml`, which since phase 3 an agent
 * may edit, so a flag that decides something Forge has already decided, or that
 * turns the server into a different kind of server, is refused here rather than
 * passed straight to the process.
 *
 * The list below was read off `llama-server --help` from the build this repo
 * ships (b12803) on 2026-12-11 — every flag in it is a real one. A flag Forge
 * does not name stays allowed, so the speculative-decoding family owners already
 * use (`--model-draft`, `--spec-type`, `--spec-draft-*`), plus `--device`,
 * `--tensor-split`, `--ubatch-size`, `--threads` and the rest, keep working
 * untouched. Matching is on the whole flag, so `--model-draft` is not `--model`
 * and `--mmproj-device` is not `--mmproj`; both `--flag value` and `--flag=value`
 * spellings are caught.
 *
 * Two enforcement points, deliberately: the schema, so a bad `config.yaml` is
 * refused at load naming the field that holds it; and `composeLlamaServerArgs`,
 * so a model that reached the composer another way cannot spawn a server with a
 * refused flag either. The owner's own `llama_server.extra_llama_server_args` in
 * `policy.yaml` is NOT guarded — the owner wrote that file and an agent cannot
 * edit it, and it is where a raw flag still belongs.
 */
interface FlagGroup {
  /** Every flag in the group, as llama.cpp spells it. */
  flags: readonly string[];
  /** Why it is refused, and what to write instead. */
  why: string;
}

const FORBIDDEN_GROUPS: readonly FlagGroup[] = [
  {
    flags: [
      '--host',
      '--port',
      '--api-key',
      '--api-key-file',
      '--ssl-key-file',
      '--ssl-cert-file',
      '--rpc',
    ],
    why:
      'Forge chooses where the server listens and how it is authenticated ' +
      '(llama_server.host, .port and .api_key in policy.yaml), and a second bind ' +
      'or an unannounced key moves the model off the port Forge reserved for it',
  },
  {
    flags: [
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
    ],
    why:
      'Forge loads the weights the entry names (gguf_path, mmproj_path), and a ' +
      'model swap, a remote download or a LoRA layer here loads a different file ' +
      'than the one this entry, its context budget and its engine were sized for',
  },
  {
    flags: [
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
    ],
    why:
      'these turn the server from a chat model into a static file server, an MCP ' +
      'host or an embedding/rerank model, and Forge would keep speaking chat ' +
      'protocol to a server that answers something else',
  },
  {
    flags: [
      '-c',
      '--ctx-size',
      '-np',
      '--parallel',
      '-ngl',
      '--gpu-layers',
      '--n-gpu-layers',
      '-b',
      '--batch-size',
    ],
    why:
      'Forge sizes every slot against its own context budget, and a raw value here ' +
      'silently splits ctx across slots or strands layers on the CPU; set num_ctx, ' +
      'n_parallel, n_gpu_layers or n_batch on the model instead',
  },
  {
    flags: [
      '--flash-attn',
      '-fa',
      '--cache-type-k',
      '-ctk',
      '--cache-type-v',
      '-ctv',
      '--jinja',
      '--no-jinja',
    ],
    why:
      'Forge sets these on every launch — flash attention, the KV cache types its ' +
      'context budget was sized against, and the jinja template it speaks chat ' +
      'protocol with — and llama.cpp keeps only the last value of a flag given ' +
      'twice, so an extra arg here overrides Forge after the fact while the model ' +
      'entry and the budget report keep naming the value that no longer applies. ' +
      'The speculative-decoding spellings (-ctkd, -ctvd) are a different flag and ' +
      'stay allowed',
  },
];

/** `flag → why`, lower-cased. llama.cpp reads flags case-sensitively, so a
 *  `--Port` is an unknown flag today, but refusing it keeps a typo from becoming
 *  a hole the day the engine starts accepting that spelling. */
const REFUSALS = new Map<string, string>(
  FORBIDDEN_GROUPS.flatMap((group) =>
    group.flags.map((flag) => [flag.toLowerCase(), group.why] as const),
  ),
);

/** The flag part of one token: `--port`, `--port=8080` and `-np=4` all report
 *  `--port`. A token with no `=` is its own flag. */
function flagOf(token: string): string {
  const equals = token.indexOf('=');
  return (equals === -1 ? token : token.slice(0, equals)).toLowerCase();
}

/** The first refused token in `args`, exactly as written, or `undefined` when
 *  every token is a flag Forge lets through (or a value, which starts with
 *  something else). */
export function forbiddenLlamaExtraArg(args: readonly string[]): string | undefined {
  for (const token of args) {
    if (!token.startsWith('-')) continue; // a value belonging to the flag before it
    if (REFUSALS.has(flagOf(token))) return token;
  }
  return undefined;
}

/** The sentence an owner reads: the flag, why Forge will not take it, and the two
 *  places it can still legitimately go. */
export function llamaExtraArgsRefusal(token: string): string {
  const why = REFUSALS.get(flagOf(token)) ?? 'Forge sets this flag itself';
  return (
    `"${token}" is not allowed in extra_llama_server_args: ${why}. ` +
    'If the raw flag is really needed, put it in llama_server.extra_llama_server_args ' +
    'in policy.yaml, which an agent cannot edit.'
  );
}

/** `extra_llama_server_args` exactly as `config.yaml` accepts it: a list of
 *  strings, none of them a flag from the groups above. `modelSchema.ts` and
 *  `schemaShared.ts`'s `SpawnSchema` both use it, so a model, its `spawn` block,
 *  its `spawn_profiles` and a shared `groups[].spawn` are all guarded by one
 *  definition — while `schema.ts`'s `LlamaServerConfigSchema` (the owner's
 *  `policy.yaml` block) keeps its plain list. */
export const LlamaExtraArgsSchema = z.array(z.string()).superRefine((args, context) => {
  const refused = forbiddenLlamaExtraArg(args);
  if (refused === undefined) return;
  context.addIssue({ code: z.ZodIssueCode.custom, message: llamaExtraArgsRefusal(refused) });
});
