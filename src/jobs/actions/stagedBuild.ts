import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { z } from 'zod';
import { writeFileAtomicSync } from '../../util/atomicWrite';
import { resolveModelEntry } from '../../config/ConfigResolver';
import type { ForgeConfig } from '../../config/types';
import { parseJson } from '../../tools/jsonInput';
import { getLogger } from '../../util/logger';
import { describeError } from '../../util/describeError';

/** Persist staged build, prior binary, and expiry time under the jobs root.
 * `switch_pending` is the only switch trigger; prepare waits for approval, apply sets it immediately.
 */
export const stagedBuildSchema = z.object({
  job_id: z.string(),
  /** The build tag, e.g. `b10991`. */
  tag: z.string(),
  /** Full path to the newly extracted `llama-server.exe`. */
  new_binary: z.string(),
  /** The `llama_server.binary` to restore if the post-check fails. */
  old_binary: z.string().optional(),
  /** The verified assets (name + digest), for the run log. */
  assets: z.array(z.object({ name: z.string(), digest: z.string() })),
  /** Epoch ms the build was staged. */
  staged_at: z.number(),
  /** True when the switch is requested and waiting for an idle tick. */
  switch_pending: z.boolean(),
  mode: z.enum(['prepare', 'apply']),
});

export type StagedBuild = z.infer<typeof stagedBuildSchema>;

/** How long a staged build stays switchable. A `prepare` approval older than
 *  this is discarded; an `apply` switch that could not happen this long is too. */
export const STAGE_TTL_MS = 24 * 60 * 60_000;

/** The `%LOCALAPPDATA%` root the builds and staging live under. Injected in
 *  tests so the action never touches the real machine directories. */
export function forgeLocalRoot(localAppData?: string): string {
  const base =
    localAppData ?? process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  return path.join(base, 'Forge');
}

/** The staging dir the downloaded zips land in. */
export function stagingDir(root: string): string {
  return path.join(root, 'staging');
}

/** The build dir a tag extracts into: `llama.cpp-<tag>\`. */
export function buildDirForTag(root: string, tag: string): string {
  return path.join(root, `llama.cpp-${tag}`);
}

/** Full path to a staged build's `llama-server.exe`. */
export function newBinaryPath(root: string, tag: string): string {
  return path.join(buildDirForTag(root, tag), 'llama-server.exe');
}

/** A build folder this pipeline extracts: `llama.cpp-b<N>`. */
const BUILD_DIR_NAME = /^llama\.cpp-b\d+$/u;

/** What `pruneOldBuilds` did, for the caller's user-facing summary. */
export interface PruneResult {
  removed: string[];
  /** Folders that could not be removed, with the reason (a running server holds its exe). */
  failed: string[];
}

/** Remove old `llama.cpp-b<N>` folders except switched, restore-target, and model-pinned builds.
 * Match protected builds by folder name; never delete other folders, and report removal failures.
 */
export function pruneOldBuilds(root: string, keep: readonly (string | undefined)[]): PruneResult {
  const kept = new Set(
    keep
      .filter((binary): binary is string => binary !== undefined && binary !== '')
      .map((binary) => path.basename(path.dirname(binary)).toLowerCase()),
  );
  const result: PruneResult = { removed: [], failed: [] };
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return result;
    throw err;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !BUILD_DIR_NAME.test(entry.name)) continue;
    if (kept.has(entry.name.toLowerCase())) continue;
    try {
      fs.rmSync(path.join(root, entry.name), { recursive: true, force: true });
      result.removed.push(entry.name);
    } catch (err) {
      result.failed.push(`${entry.name} (${(err as Error).message})`);
    }
  }
  return result;
}

/** The binaries models pin with their own `llama_server_binary`, which a prune must keep.
 *
 *  It takes the whole config, not just the model list, because since phase 2 a
 *  model can inherit `llama_server_binary` from its `engine` in
 *  `~/.forge/policy.yaml`: a prune that read `config.models` raw would delete the
 *  build a migrated model is still running, one rename away from being a
 *  rollback the owner cannot make.
 */
export function modelPinnedBinaries(config: ForgeConfig): string[] {
  return config.models
    .map((model) => resolveModelEntry(config, model.name) ?? model)
    .flatMap((model) => (model.llama_server_binary ? [model.llama_server_binary] : []));
}

/** Sentences for a user-facing summary, or '' when nothing was pruned. */
export function describePrune(result: PruneResult): string {
  const parts: string[] = [];
  if (result.removed.length) parts.push(`Removed old builds: ${result.removed.join(', ')}.`);
  if (result.failed.length) parts.push(`Could not remove: ${result.failed.join('; ')}.`);
  return parts.join(' ');
}

/** The staged-metadata file for a job. */
function stagedFile(jobsRoot: string, jobId: string): string {
  return path.join(jobsRoot, 'staged', `${jobId}.json`);
}

/** Read a job's staged build, or undefined when none (or it is malformed). */
export function readStaged(jobsRoot: string, jobId: string): StagedBuild | undefined {
  const full = stagedFile(jobsRoot, jobId);
  let raw: string;
  try {
    raw = fs.readFileSync(full, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  const json = parseJson(raw);
  if (!json.ok) {
    // A corrupt staged file is recoverable: the next stage overwrites it.
    getLogger().warn(`[stagedBuild] corrupt staged file ${full}: ${describeError(json.error)}`);
    return undefined;
  }
  const checked = stagedBuildSchema.safeParse(json.value);
  if (!checked.success) {
    getLogger().warn(
      `[stagedBuild] ${full} is not a staged build: ${checked.error.message}; treated as none`,
    );
    return undefined;
  }
  return checked.data;
}

/** Write a job's staged build atomically. */
export function writeStaged(jobsRoot: string, staged: StagedBuild): void {
  const full = stagedFile(jobsRoot, staged.job_id);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  writeFileAtomicSync(full, JSON.stringify(staged, null, 2));
}

/** Clear a job's staged build (after a successful switch or an expiry). */
export function clearStaged(jobsRoot: string, jobId: string): void {
  try {
    fs.unlinkSync(stagedFile(jobsRoot, jobId));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/** True when a staged build is older than the TTL (its approval has expired). */
export function isStale(staged: StagedBuild, now: number): boolean {
  return now - staged.staged_at > STAGE_TTL_MS;
}
