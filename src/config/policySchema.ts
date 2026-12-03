import { z } from 'zod';
import { ForgeConfigShape } from './schema';
import { EnginesSchema, ModelHostsSchema } from './engineSchema';

/** Schema for owner-controlled `~/.forge/policy.yaml`: agent permissions,
 * reachable hosts/roots, and programs Forge may run. Reuse config shapes so
 * validation cannot drift. Duplicate keys across files are rejected by
 * `PolicyLoader`; policy-only keys cannot enter `config.yaml`.
 */

/** Keys belong in policy.yaml when they affect agent reach or name a program
 * Forge runs, including narrowing rules an agent could loosen. Model tuning
 * stays in config.yaml. Search blocks stay with policy because they choose
 * destinations/secrets; related options stay with those blocks.
 */
export const POLICY_KEYS = [
  'permissions',
  'approvals',
  'fetch',
  'exec',
  'browser',
  'search',
  'image_search',
  'agent_bus',
  'agent_bridge',
  'agent_links',
  'control_server',
  'cloud_relay',
  'model_starter',
  'remote',
  'jobs',
  'mcp_servers',
  'extra_file_roots',
  'templates_dir',
  'llama_server',
  'ollama',
  'image_generation',
  'voice',
  'engines',
  'model_hosts',
] as const;

export type PolicyKey = (typeof POLICY_KEYS)[number];

/** Allowed in both files: YAML anchors cannot cross a file boundary, so a policy
 *  file that wants its own anchors needs its own copy. Inert to Forge either way
 *  — Zod strips it, and `config.yaml`'s copy is the one the wizard maintains. */
export const SHARED_ANCHOR_KEY = 'x_shared';

export const PolicyConfigSchema = z.object({
  permissions: ForgeConfigShape.permissions,
  approvals: ForgeConfigShape.approvals,
  fetch: ForgeConfigShape.fetch,
  exec: ForgeConfigShape.exec,
  browser: ForgeConfigShape.browser,
  search: ForgeConfigShape.search,
  image_search: ForgeConfigShape.image_search,
  agent_bus: ForgeConfigShape.agent_bus,
  agent_bridge: ForgeConfigShape.agent_bridge,
  agent_links: ForgeConfigShape.agent_links,
  control_server: ForgeConfigShape.control_server,
  cloud_relay: ForgeConfigShape.cloud_relay,
  model_starter: ForgeConfigShape.model_starter,
  remote: ForgeConfigShape.remote,
  jobs: ForgeConfigShape.jobs,
  mcp_servers: ForgeConfigShape.mcp_servers,
  extra_file_roots: ForgeConfigShape.extra_file_roots,
  templates_dir: ForgeConfigShape.templates_dir,
  llama_server: ForgeConfigShape.llama_server,
  ollama: ForgeConfigShape.ollama,
  image_generation: ForgeConfigShape.image_generation,
  voice: ForgeConfigShape.voice,
  engines: EnginesSchema,
  model_hosts: ModelHostsSchema,
});

export type PolicyConfig = z.infer<typeof PolicyConfigSchema>;

const policyKeySet = new Set<string>(POLICY_KEYS);

/** Every top-level key config.yaml accepts that policy.yaml does not — derived
 *  from the config schema so a new config key cannot quietly become acceptable
 *  in both files. */
const configOnlyKeySet = new Set<string>(
  Object.keys(ForgeConfigShape).filter((key) => !policyKeySet.has(key)),
);

export function isPolicyKey(key: string): boolean {
  return policyKeySet.has(key);
}

/** Is `key` a key config.yaml accepts (so a policy.yaml that names it holds a
 *  block that was written into the wrong file)? */
export function isConfigOnlyKey(key: string): boolean {
  return configOnlyKeySet.has(key);
}

/** The keys policy.yaml accepts, for an error that lists them rather than
 *  guessing what the owner meant. */
export function policyKeyList(): string[] {
  return [...POLICY_KEYS];
}
