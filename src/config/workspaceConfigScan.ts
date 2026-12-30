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
  const scan: GatedScan = { programs: [], endpoints: [] };
  const groups = working['groups'];
  for (const [top, value] of Object.entries(working)) {
    if (top === SHARED_ANCHOR_KEY) continue;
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
