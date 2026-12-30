/**
 * What a workspace `config.yaml` can make Forge RUN or CONNECT TO, found by walking
 * the raw YAML map (before schema defaults). Pure: no `vscode`, no disk.
 *
 * Every hit is a `TrustItem`: a canonical `id` the approval record stores, one line
 * for the modal, and a `drop()` that removes the item from the working copy this
 * scan was given. The gate (`workspaceConfigTrust.ts`) decides which items to drop;
 * this file only says what is there.
 *
 * Programs: MCP servers (name + command + args), every exec-named field
 * (`isExecNamedField`, `ENGINE_EXEC_FIELDS`), and the explicit program fields below.
 * Endpoints: every non-loopback `endpoint`, `remote_start.starter`, a wake relay
 * host, and a cloud provider that falls back to its default endpoint.
 *
 * A held item is removed by the smallest unit whose schema does not allow a missing
 * field: an image backend, a model, the whole `gate_commands` block, or a feature
 * switch (voice, embeddings, output). Deleting a required field in place would make
 * the config fail to parse before the prompt could show, so the owner scanners below
 * take those keys over and the generic walk skips them (`own`).
 */
import { isExecNamedField } from './PolicyLoader';
import { ENGINE_EXEC_FIELDS } from './engineSchema';
import { SHARED_ANCHOR_KEY } from './policySchema';
import { endpointHostOf, isLoopbackHost } from './hostAddress';
import { isJsonObject } from '../util/jsonInput';

export interface TrustItem {
  /** What the approval record stores: `mcp:[…]`, `<path>=<json>`, an origin, `provider:<name>`, `host:<ip>`. */
  id: string;
  /** One line for the modal, in the owner's words. */
  line: string;
  /** Removes this item from the working copy the scan was given. */
  drop: () => void;
}

export interface GatedScan {
  programs: TrustItem[];
  endpoints: TrustItem[];
  /** Keys an owner scanner has taken over, by the object that holds them. */
  owned: Map<Record<string, unknown>, Set<string>>;
}

function own(scan: GatedScan, node: Record<string, unknown>, key: string): void {
  const keys = scan.owned.get(node) ?? new Set<string>();
  keys.add(key);
  scan.owned.set(node, keys);
}

function isOwned(scan: GatedScan, node: Record<string, unknown>, key: string): boolean {
  return scan.owned.get(node)?.has(key) === true;
}

function program(scan: GatedScan, id: string, line: string, drop: () => void): void {
  scan.programs.push({ id, line, drop });
}

/** Program fields that do not match the exec-name vocabulary but still run or
 *  point at a program: a media or video tool, a CLI agent, a server argument list. */
const EXTRA_PROGRAM_KEYS: ReadonlySet<string> = new Set([
  'cli',
  'python',
  'ffmpeg',
  'ffmpeg_path',
  'launcher',
  'claude_cli',
  'codex_cli',
  'copilot_cli',
  'antigravity_cli',
  'extra_llama_server_args',
]);

/** Cloud providers whose default endpoint is not this machine. */
const CLOUD_PROVIDERS: ReadonlySet<string> = new Set(['openrouter', 'openai']);

function isProgramField(key: string, parentKey: string | undefined): boolean {
  if (isExecNamedField(key) || (ENGINE_EXEC_FIELDS as readonly string[]).includes(key)) return true;
  if (EXTRA_PROGRAM_KEYS.has(key)) return true;
  return parentKey === 'gate_commands' && (key === 'tests' || key === 'typecheck');
}

function compact(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

/** The origin an endpoint is approved by: scheme, host and port. Undefined when the
 *  string is not a URL, which the schema refuses elsewhere. */
function originOf(url: string): string | undefined {
  try {
    const { origin } = new URL(url);
    return origin === 'null' ? undefined : origin;
  } catch {
    return undefined;
  }
}

/** A non-loopback endpoint is an item. Loopback never is: a server on this machine
 *  is not a way out (`PolicyLoader`'s rule, kept here). */
function endpointItem(url: unknown, line: string, drop: () => void): TrustItem | undefined {
  if (typeof url !== 'string') return undefined;
  const host = endpointHostOf(url);
  if (!host || isLoopbackHost(host)) return undefined;
  const id = originOf(url);
  return id === undefined ? undefined : { id, line, drop };
}

function removeFromArray<T>(list: T[], entry: T): () => void {
  return () => {
    const index = list.indexOf(entry);
    if (index >= 0) list.splice(index, 1);
  };
}

/** `mcp_servers`: each server is one program, identified by name, command and args. */
function scanMcp(servers: unknown[], scan: GatedScan, root: Record<string, unknown>): void {
  for (const server of servers) {
    if (!isJsonObject(server)) continue;
    const name = server['name'];
    const command = server['command'];
    if (typeof name !== 'string' || typeof command !== 'string') continue;
    const args = Array.isArray(server['args']) ? server['args'] : [];
    scan.programs.push({
      id: `mcp:${JSON.stringify([name, command, args])}`,
      line: `MCP server "${name}" runs: ${[command, ...args.map(String)].join(' ')}`,
      drop: () => {
        removeFromArray(servers, server)();
        if (servers.length === 0) delete root['mcp_servers'];
      },
    });
  }
}

/** One model entry. Its endpoint is the model's own, else the last group that names
 *  one (the rule `effectiveGroupField` applies). A cloud provider with neither is
 *  judged by its name: its default endpoint is on the internet. */
function scanModel(
  models: unknown[],
  model: Record<string, unknown>,
  label: string,
  groups: unknown,
  scan: GatedScan,
): void {
  const drop = removeFromArray(models, model);
  scanModelPrograms(model, label, drop, scan);
  const effective = effectiveEndpoint(model, groups);
  if (effective !== undefined) {
    const item = endpointItem(effective, `model ${label}: endpoint ${effective}`, drop);
    if (item) scan.endpoints.push(item);
  } else if (typeof model['provider'] === 'string' && CLOUD_PROVIDERS.has(model['provider'])) {
    scan.endpoints.push({
      id: `provider:${model['provider']}`,
      line: `model ${label}: cloud provider ${model['provider']} (its default endpoint)`,
      drop,
    });
  }
  const remote = model['remote_start'];
  if (isJsonObject(remote)) {
    const starters = Array.isArray(remote['starter']) ? remote['starter'] : [remote['starter']];
    for (const starter of starters) {
      const item = endpointItem(starter, `model ${label}: remote_start ${String(starter)}`, () => {
        delete model['remote_start'];
      });
      if (item) scan.endpoints.push(item);
    }
  }
  walkObject(model, label, scan, { skipEndpoint: true });
}

/** A model's own program fields. `cli` and `llama_server_binary` are required by the
 *  model's provider, so the model goes with them; `stop_command` goes with its
 *  `stop_on_exit` switch. */
function scanModelPrograms(
  model: Record<string, unknown>,
  label: string,
  dropModel: () => void,
  scan: GatedScan,
): void {
  for (const key of ['cli', 'llama_server_binary'] as const) {
    const value = model[key];
    if (typeof value !== 'string') continue;
    own(scan, model, key);
    program(
      scan,
      `models[${label}].${key}=${JSON.stringify(value)}`,
      `model ${label}: ${key} ${value}`,
      dropModel,
    );
  }
  // Index access by name: the id string below must stay byte-identical, because approval
  // records store it.
  const STOP = 'stop_command';
  const stop = model[STOP];
  if (stop !== undefined) {
    own(scan, model, STOP);
    program(
      scan,
      `models[${label}].${STOP}=${JSON.stringify(stop)}`,
      `model ${label}: ${STOP} ${compact(stop)}`,
      () => {
        delete model[STOP];
        delete model['stop_on_exit'];
      },
    );
  }
}

function effectiveEndpoint(model: Record<string, unknown>, groups: unknown): string | undefined {
  if (typeof model['endpoint'] === 'string') return model['endpoint'];
  const names = Array.isArray(model['groups'])
    ? model['groups']
    : typeof model['group'] === 'string'
      ? [model['group']]
      : [];
  let found: string | undefined;
  for (const name of names) {
    const group = isJsonObject(groups) ? groups[String(name)] : undefined;
    if (isJsonObject(group) && typeof group['endpoint'] === 'string') {
      found = group['endpoint'];
    }
  }
  return found;
}

/** Image backends: a backend's binary and endpoint go with the backend. A backend with
 *  no endpoint on `openai` is held as that provider's default endpoint. */
function scanImage(working: Record<string, unknown>, scan: GatedScan): void {
  const image = working['image_generation'];
  if (!isJsonObject(image)) return;
  const backends = Array.isArray(image['backends']) ? image['backends'] : [];
  for (const backend of backends) {
    if (!isJsonObject(backend)) continue;
    const name = String(backend['name'] ?? '?');
    const drop = (): void => dropImageBackend(working, image, backend);
    if (typeof backend['binary'] === 'string') {
      own(scan, backend, 'binary');
      program(
        scan,
        `image:${name}:binary=${JSON.stringify(backend['binary'])}`,
        `image backend ${name} runs ${backend['binary']}`,
        drop,
      );
    }
    own(scan, backend, 'endpoint');
    const endpoint = backend['endpoint'];
    if (typeof endpoint === 'string') {
      const item = endpointItem(endpoint, `image backend ${name}: endpoint ${endpoint}`, drop);
      if (item) scan.endpoints.push(item);
    } else if (backend['provider'] === 'openai') {
      scan.endpoints.push({
        id: 'provider:openai',
        line: `image backend ${name}: cloud provider openai (its default endpoint)`,
        drop,
      });
    }
  }
  const upscale = image['upscale'];
  if (isJsonObject(upscale) && typeof upscale['binary'] === 'string') {
    own(scan, upscale, 'binary');
    program(
      scan,
      `image_generation.upscale.binary=${JSON.stringify(upscale['binary'])}`,
      `image upscale runs ${upscale['binary']}`,
      () => {
        delete image['upscale'];
      },
    );
  }
}

function dropImageBackend(
  working: Record<string, unknown>,
  image: Record<string, unknown>,
  backend: Record<string, unknown>,
): void {
  const backends = image['backends'];
  if (!Array.isArray(backends)) return;
  removeFromArray(backends, backend)();
  if (backends.length === 0) {
    delete working['image_generation'];
    return;
  }
  if (image['default'] === backend['name']) delete image['default'];
}

/** Voice binaries switch voice off (or output off for Piper): the schema requires the
 *  binary only while its feature is on, so the feature goes, not the field. */
function scanVoice(working: Record<string, unknown>, scan: GatedScan): void {
  const voice = working['voice'];
  if (!isJsonObject(voice)) return;
  const voiceOff = (): void => {
    voice['enabled'] = false;
  };
  if (typeof voice['whisper_binary'] === 'string') {
    own(scan, voice, 'whisper_binary');
    program(
      scan,
      `voice.whisper_binary=${JSON.stringify(voice['whisper_binary'])}`,
      `voice runs ${voice['whisper_binary']}`,
      voiceOff,
    );
  }
  const server = voice['server'];
  if (isJsonObject(server) && typeof server['binary'] === 'string') {
    own(scan, server, 'binary');
    program(
      scan,
      `voice.server.binary=${JSON.stringify(server['binary'])}`,
      `voice server runs ${server['binary']}`,
      voiceOff,
    );
  }
  const output = voice['output'];
  if (isJsonObject(output) && typeof output['piper_binary'] === 'string') {
    own(scan, output, 'piper_binary');
    program(
      scan,
      `voice.output.piper_binary=${JSON.stringify(output['piper_binary'])}`,
      `voice output runs ${output['piper_binary']}`,
      () => {
        output['enabled'] = false;
      },
    );
  }
}

/** `llama_server.binary` is required by any llama.cpp model without its own binary, and
 *  by embeddings. Dropping it drops those models and turns embeddings off. */
function scanLlama(working: Record<string, unknown>, scan: GatedScan): void {
  const llama = working['llama_server'];
  if (!isJsonObject(llama) || typeof llama['binary'] !== 'string') return;
  own(scan, llama, 'binary');
  program(
    scan,
    `llama_server.binary=${JSON.stringify(llama['binary'])}`,
    `llama_server runs ${llama['binary']} for llama.cpp models and embeddings`,
    () => {
      dropLlamaBinary(working, llama);
    },
  );
}

function dropLlamaBinary(working: Record<string, unknown>, llama: Record<string, unknown>): void {
  delete llama['binary'];
  const models = working['models'];
  if (Array.isArray(models)) {
    for (const model of models.slice()) {
      if (
        isJsonObject(model) &&
        model['provider'] === 'llama.cpp' &&
        model['llama_server_binary'] === undefined
      ) {
        removeFromArray(models, model)();
      }
    }
  }
  const embeddings = working['embeddings'];
  if (isJsonObject(embeddings)) embeddings['enabled'] = false;
}

/** `gate_commands` needs both its test and type-check commands, so the block goes whole. */
function scanGateCommands(working: Record<string, unknown>, scan: GatedScan): void {
  const gate = working['gate_commands'];
  if (!isJsonObject(gate)) return;
  own(scan, working, 'gate_commands');
  program(scan, `gate_commands=${JSON.stringify(gate)}`, `gate_commands = ${compact(gate)}`, () => {
    delete working['gate_commands'];
  });
}

interface WalkOptions {
  /** A model's endpoint is judged by `scanModel`, not by the generic walk. */
  skipEndpoint?: boolean;
}

/** Generic walk: exec-named and explicit program fields, every other endpoint, and a
 *  wake relay host. Arrays keep their index in the label. */
function walkObject(
  node: Record<string, unknown>,
  label: string,
  scan: GatedScan,
  options: WalkOptions = {},
  parentKey?: string,
): void {
  for (const [key, child] of Object.entries(node)) {
    if (isOwned(scan, node, key)) continue;
    const childLabel = label === '' ? key : `${label}.${key}`;
    if (key === 'endpoint' && !options.skipEndpoint) {
      const item = endpointItem(child, `${childLabel}: ${compact(child)}`, () => {
        delete node[key];
      });
      if (item) scan.endpoints.push(item);
      continue;
    }
    if (key === 'wake_relay' && isJsonObject(child) && typeof child['host'] === 'string') {
      const host = child['host'];
      if (!isLoopbackHost(host)) {
        scan.endpoints.push({
          id: `host:${host}`,
          line: `${childLabel}: wake relay host ${host}`,
          drop: () => {
            delete node[key];
          },
        });
      }
      continue;
    }
    if (isProgramField(key, parentKey) && child !== undefined && child !== null) {
      scan.programs.push({
        id: `${childLabel}=${JSON.stringify(child)}`,
        line: `${childLabel} = ${compact(child)}`,
        drop: () => {
          delete node[key];
        },
      });
      continue;
    }
    walkValue(child, childLabel, scan, key);
  }
}

function walkValue(value: unknown, label: string, scan: GatedScan, key: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkValue(item, `${label}[${index}]`, scan, key));
    return;
  }
  if (isJsonObject(value)) walkObject(value, label, scan, {}, key);
}

/**
 * Every program and endpoint in `working`, with the removal that takes each one out.
 * Read-only: it never changes `working`, only the `drop()` closures do.
 */
export function scanGated(working: Record<string, unknown>): GatedScan {
  const scan: GatedScan = { programs: [], endpoints: [], owned: new Map() };
  const groups = working['groups'];
  scanImage(working, scan);
  scanVoice(working, scan);
  scanLlama(working, scan);
  scanGateCommands(working, scan);
  for (const [top, value] of Object.entries(working)) {
    if (top === SHARED_ANCHOR_KEY || isOwned(scan, working, top)) continue;
    if (top === 'mcp_servers' && Array.isArray(value)) {
      scanMcp(value, scan, working);
      continue;
    }
    if (top === 'models' && Array.isArray(value)) {
      value.forEach((entry, index) => {
        if (!isJsonObject(entry)) return;
        const name = entry['name'];
        const label = `models[${typeof name === 'string' ? name : index}]`;
        scanModel(value, entry, label, groups, scan);
      });
      continue;
    }
    walkValue(value, top, scan, top);
  }
  return scan;
}

/** Canonical ids of every program in `raw`, in the order the file lists them. */
export function programIds(raw: Record<string, unknown>): string[] {
  return unique(scanGated(structuredCopy(raw)).programs.map((item) => item.id));
}

/** Canonical origins of every non-loopback endpoint in `raw`. */
export function endpointIds(raw: Record<string, unknown>): string[] {
  return unique(scanGated(structuredCopy(raw)).endpoints.map((item) => item.id));
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function structuredCopy(raw: Record<string, unknown>): Record<string, unknown> {
  return structuredClone(raw);
}
