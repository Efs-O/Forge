/**
 * The owner's decisions on workspace configs, as stored in globalState under
 * `forge.workspaceConfigTrust`: realpath of the workspace `.forge` folder → what was
 * trusted and what was declined. Pure: no `vscode`, no disk. The VS Code reader and
 * the prompt live in `src/vscode/workspaceConfigTrustPrompt.ts`.
 */
import { z } from 'zod';
import type { TrustApproval } from './workspaceConfigTrust';

export const WORKSPACE_TRUST_STATE_KEY = 'forge.workspaceConfigTrust';

const EntrySchema = z.object({
  /** Set only by an approval. A decline alone leaves it out, so the entry is not an approval. */
  approvedAt: z.string().optional(),
  programs: z.array(z.string()),
  endpoints: z.array(z.string()),
  /** Item ids the owner dismissed. Not approved, and not asked about again. */
  declined: z.array(z.string()).default([]),
});

const RecordSchema = z.record(z.string(), EntrySchema);

export type WorkspaceTrustRecord = z.infer<typeof RecordSchema>;

/**
 * What `loadConfig` is told about where a config came from, read per call.
 * - `global`: global storage, `forge.configFile`, or the raw file a migration reads.
 *   Never gated.
 * - `workspace`: the workspace's `.forge/config.yaml`. Gated by `approval`, which is
 *   undefined when the owner has not trusted it or the window is in Restricted Mode.
 */
export type ConfigTrust =
  | { source: 'global' }
  | { source: 'workspace'; approval: TrustApproval | undefined };

/** Given the storage directory a config is loaded from, say how to treat it. */
export type ConfigTrustSource = (storagePath: string) => ConfigTrust;

export const GLOBAL_CONFIG_TRUST: ConfigTrustSource = () => ({ source: 'global' });

/** Parse a stored record. A value that does not match the shape is treated as
 *  empty: nothing is trusted, so the workspace config stays gated. */
export function parseTrustRecord(value: unknown): WorkspaceTrustRecord {
  const parsed = RecordSchema.safeParse(value);
  return parsed.success ? parsed.data : {};
}

export function approvalFor(
  record: WorkspaceTrustRecord,
  realpath: string,
): TrustApproval | undefined {
  const entry = record[realpath];
  if (entry?.approvedAt === undefined) return undefined;
  return { programs: [...entry.programs], endpoints: [...entry.endpoints] };
}

/** Item ids this folder's owner has dismissed. */
export function declinedFor(record: WorkspaceTrustRecord, realpath: string): string[] {
  return [...(record[realpath]?.declined ?? [])];
}

/** Add the approved items to this folder's entry. Earlier approvals are kept, so a
 *  later approval only adds what is new. */
export function unionApproval(
  record: WorkspaceTrustRecord,
  realpath: string,
  items: TrustApproval,
  approvedAt: string,
): WorkspaceTrustRecord {
  const previous = record[realpath];
  const programs = [...new Set([...(previous?.programs ?? []), ...items.programs])];
  const endpoints = [...new Set([...(previous?.endpoints ?? []), ...items.endpoints])];
  return {
    ...record,
    [realpath]: { approvedAt, programs, endpoints, declined: previous?.declined ?? [] },
  };
}

/** Remember dismissed item ids, so the same items are not asked about again. Does not
 *  approve anything: an entry with no `approvedAt` is not an approval. */
export function unionDeclined(
  record: WorkspaceTrustRecord,
  realpath: string,
  ids: string[],
): WorkspaceTrustRecord {
  const previous = record[realpath];
  const declined = [...new Set([...(previous?.declined ?? []), ...ids])];
  return {
    ...record,
    [realpath]: {
      ...(previous?.approvedAt === undefined ? {} : { approvedAt: previous.approvedAt }),
      programs: previous?.programs ?? [],
      endpoints: previous?.endpoints ?? [],
      declined,
    },
  };
}

/** Forget every approval and every dismissal. The next load asks again. */
export function forgetAllApprovals(): WorkspaceTrustRecord {
  return {};
}
