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

/** Allowed in both files: YAML anchors cannot cross a file boundary, so a policy
 *  file that wants its own anchors needs its own copy. Inert to Forge either way
 *  — Zod strips it, and `config.yaml`'s copy is the one the wizard maintains. */
export const SHARED_ANCHOR_KEY = 'x_shared';

/** Keys `policy.yaml` still reads, but only until the version named here. Each
 *  one has since moved to `config.yaml`, and an owner whose file still holds it
 *  gets a deprecation warning instead of a load that refuses — the point of the
 *  grace is that a Forge upgrade cannot be the thing that stops somebody's chat.
 *
 *  `agent_links` (plan §3.1): it names no program, binds no port and gates no
 *  tool, so it was never a policy block in the first place. `assertNoSharedKeys`
 *  still refuses it in BOTH files, so the grace cannot make the read order pick
 *  a winner. Delete this row, the matching `PolicyConfigSchema` field and the
 *  warning branch in `PolicyLoader.assertPolicyKeys` in `0.18.0`. */
export const POLICY_GRACE_KEYS: Readonly<Record<string, string>> = {
  agent_links: '0.18.0',
};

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
  // Not in `POLICY_KEYS` any more, but kept here so a `policy.yaml` that still
  // holds the block is VALIDATED rather than silently stripped while the grace in
  // `POLICY_GRACE_KEYS` is in force. Delete with the grace row in `0.18.0`.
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
