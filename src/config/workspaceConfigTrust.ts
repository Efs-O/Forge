/**
 * The pure trust gate for a workspace `config.yaml`. No `vscode`, no disk.
 *
 * A workspace config is a repository file: anyone who can commit to it could name a
 * program to run or a host to reach. So until the owner trusts it, the parts that
 * run or connect are held back, and the permissions block is replaced by a
 * locked-down set. Trust is per item (see `workspaceConfigScan.ts`): a later change
 * that adds a new item asks again, and an edit that only tightens or loosens
 * permissions never asks.
 */
import { scanGated, type TrustItem } from './workspaceConfigScan';

/** What the owner has trusted: the program ids and the non-loopback origins. */
export interface TrustApproval {
  programs: string[];
  endpoints: string[];
}

/** Items the owner has not trusted yet, with the lines the modal shows. */
export interface PendingTrust {
  newPrograms: string[];
  newEndpoints: string[];
  lines: string[];
}

export interface GatedConfig {
  /** The config Forge loads: gated items removed, permissions set if not trusted. */
  raw: Record<string, unknown>;
  /** Present when something is held back or the permissions are locked. */
  pending?: PendingTrust;
}

/** Used until the owner trusts a workspace config. Read-only: no write, no delete,
 *  no terminal or headless runs, no search or fetch, no git writes, no delegation,
 *  no browser or desktop. Chats can still be started and steered. */
export const LOCKED_PERMISSIONS: Readonly<Record<string, unknown>> = {
  fs: { read: true, write: false, delete: false },
  net: { search: false, fetch: false },
  exec: { terminal: false, headless: false },
  git: { read: false, write: false },
  agents: { delegate: false },
  chats: { new_chat: false, steer: false },
  browser: { enabled: false },
  desktop: { enabled: false },
};

const LEGACY_PERMISSION_NAMES =
  'read, write, delete, terminal, headless, search, fetch, git-read, git-write, delegate';

/** One line per gated item in `raw`, what the modal shows for each. Read-only. */
export function describeGated(raw: Record<string, unknown>): string[] {
  const scan = scanGated(structuredClone(raw));
  return [...scan.programs, ...scan.endpoints].map((item) => item.line);
}

function uniqueIds(items: TrustItem[]): string[] {
  return [...new Set(items.map((item) => item.id))];
}

function permissionLine(hadBlock: boolean): string {
  if (hadBlock) {
    return 'permissions: your permissions block is off until you trust these settings; Forge uses read-only defaults (read files; no write, delete, terminal, network or git writes).';
  }
  return `no permissions block: Forge would grant ${LEGACY_PERMISSION_NAMES}; until you trust these settings it uses read-only defaults.`;
}

/**
 * Judge a workspace config against what the owner has trusted.
 *
 * - `approval` undefined (no record): every program and endpoint is held back, and
 *   permissions are replaced by `LOCKED_PERMISSIONS` (a missing block is not legacy).
 * - `approval` given: only items not in it are held back; permissions are left as
 *   written, so an edit to them never asks.
 *
 * Held-back items are removed from the returned copy, so nothing unapproved runs or
 * connects. `raw` itself is never changed.
 */
export function gateWorkspaceConfig(
  raw: Record<string, unknown>,
  approval: TrustApproval | undefined,
): GatedConfig {
  const working = structuredClone(raw);
  const scan = scanGated(working);
  const trustedPrograms = new Set(approval?.programs ?? []);
  const trustedEndpoints = new Set(approval?.endpoints ?? []);
  const heldPrograms = scan.programs.filter((item) => !trustedPrograms.has(item.id));
  const heldEndpoints = scan.endpoints.filter((item) => !trustedEndpoints.has(item.id));
  for (const item of [...heldPrograms, ...heldEndpoints]) item.drop();

  const lines = [...heldPrograms, ...heldEndpoints].map((item) => item.line);
  if (approval === undefined) {
    const hadBlock = working['permissions'] !== undefined;
    working['permissions'] = structuredClone(LOCKED_PERMISSIONS);
    lines.push(permissionLine(hadBlock));
  }
  if (approval !== undefined && heldPrograms.length === 0 && heldEndpoints.length === 0) {
    return { raw: working };
  }
  return {
    raw: working,
    pending: {
      newPrograms: uniqueIds(heldPrograms),
      newEndpoints: uniqueIds(heldEndpoints),
      lines,
    },
  };
}
