import type { ForgeConfig } from '../config/types';
import type { ToolPermission } from './ToolRegistry';

// Legacy configs with no permissions block get the shipped defaults; keep this list aligned with `permissionsSchema.ts`.
const LEGACY_PERMISSIONS: readonly ToolPermission[] = [
  'read',
  'write',
  'delete',
  'terminal',
  'headless',
  'search',
  'fetch',
  'git-read',
  'git-write',
  'delegate',
];

/**
 * Resolve config switches into the exact capabilities exposed to the model.
 * An omitted permissions block preserves pre-permissions Forge behavior.
 * Once a group is present, its schema defaults and explicit values are
 * authoritative for every capability in that group.
 */
const PERMISSION_ENTRIES: readonly (readonly [
  ToolPermission,
  (p: NonNullable<ForgeConfig['permissions']>) => boolean | undefined,
  boolean,
])[] = [
  ['read', (p) => p.fs?.read, true],
  ['write', (p) => p.fs?.write, true],
  ['delete', (p) => p.fs?.delete, false],
  ['search', (p) => p.net?.search, false],
  ['fetch', (p) => p.net?.fetch, false],
  ['terminal', (p) => p.exec?.terminal, false],
  ['headless', (p) => p.exec?.headless, false],
  ['git-read', (p) => p.git?.read, true],
  ['git-write', (p) => p.git?.write, false],
  ['delegate', (p) => p.agents?.delegate, true],
  // browser / desktop are deny-by-default: a config with no `permissions`
  // block (LEGACY_PERMISSIONS) grants neither, so the families stay off for
  // existing users. An explicit `permissions` block makes the schema defaults
  // authoritative, and both default to `enabled: false`.
  ['browser', (p) => p.browser?.enabled, false],
  ['desktop', (p) => p.desktop?.enabled, false],
];

export function resolveToolPermissions(config: ForgeConfig): Set<ToolPermission> {
  const configured = config.permissions;
  if (!configured) return new Set(LEGACY_PERMISSIONS);

  const allowed = new Set<ToolPermission>();
  for (const [permission, read, fallback] of PERMISSION_ENTRIES) {
    if (read(configured) ?? fallback) allowed.add(permission);
  }
  // agents.cloud_workers is still accepted by the schema so existing configs
  // keep booting, but dispatch_workers no longer exists — it grants nothing
  // and is deliberately not resolved into a capability.
  return allowed;
}

/**
 * Capabilities that are deny-by-default, paired with the key that grants them.
 * `fs.read`, `fs.write` and `git.read` default to true and so can never go
 * dark by omission — they are absent here on purpose.
 */
const DENY_BY_DEFAULT: readonly (readonly [
  string,
  (p: NonNullable<ForgeConfig['permissions']>) => boolean | undefined,
])[] = [
  ['fs.delete', (p) => p.fs?.delete],
  ['exec.terminal', (p) => p.exec?.terminal],
  ['exec.headless', (p) => p.exec?.headless],
  ['net.search', (p) => p.net?.search],
  ['net.fetch', (p) => p.net?.fetch],
  ['git.write', (p) => p.git?.write],
  ['browser', (p) => p.browser?.enabled],
  ['desktop', (p) => p.desktop?.enabled],
];

/** Reports permissions disabled by omission, not explicit `false`; an explicit denial is intentional. Returns config keys so warnings name the setting to change. */
export function permissionsSuppressedByBlock(config: ForgeConfig): string[] {
  const configured = config.permissions;
  if (!configured) return [];
  return DENY_BY_DEFAULT.filter(([, read]) => read(configured) === undefined).map(([key]) => key);
}
