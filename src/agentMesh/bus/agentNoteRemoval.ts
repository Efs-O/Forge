/** Tracks Forge-owned instruction-note and skill paths for cleanup when the mesh is disabled or Forge is uninstalled. Removal edits only marked note sections and registry-owned skills; this module has no VS Code dependency. */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { z } from 'zod';
import {
  AGENTS_MD_IMPORT_FILE_CONTENT,
  AGENT_INSTRUCTION_FILE_NAMES,
  removeAgentMeshSections,
} from './agentMeshNote';
import { removeExcludeLine, type NoteExcludeTarget } from './agentNoteGit';
import { SKILL_MARKER_FILE } from './agentSkillInstall';
import { writeFileAtomicSync, type AtomicWriteOptions } from '../../util/atomicWrite';
import { describeError, errorMessage } from '../../util/describeError';
import { isJsonObject, parseJson } from '../../util/jsonInput';
import { errorCode } from '../../util/errorCode';

/** One recorded file: where it is, whether Forge created it, and — when Forge
 *  made git ignore it — the exclude line to take back out with it. */
export interface NoteFileRecord {
  path: string;
  created: boolean;
  exclude?: NoteExcludeTarget;
}

const REGISTRY_VERSION = 1;

/** Validate entries because another Forge window/build or uninstall script may read the registry.
 * Malformed data yields no registry; tolerate and drop unknown fields.
 */
const NoteExcludeSchema = z.object({ file: z.string(), line: z.string() });

const NoteFileRecordSchema = z.object({
  path: z.string(),
  created: z.boolean(),
  /** `undefined` and `null` both mean "Forge never git-ignored this file". */
  exclude: NoteExcludeSchema.nullish(),
});

const RegistrySchema = z.object({
  version: z.literal(REGISTRY_VERSION),
  files: z.array(NoteFileRecordSchema),
});

/** Where the registry lives. `home` is a parameter rather than `os.homedir()` so
 *  a test can point the whole feature at a temporary folder — and so a test that
 *  reached the real home is visible instead of quietly editing the owner's file. */
export function noteFilesRegistryPath(home: string = os.homedir()): string {
  return path.join(home, '.forge', 'agent-bus', 'note-files.json');
}

function registryText(files: readonly NoteFileRecord[]): string {
  return `${JSON.stringify({ version: REGISTRY_VERSION, files }, null, 2)}\n`;
}

/**
 * Options for a registry write. Production passes nothing and keeps the
 * writer's 2.5 s rename-retry budget; a caller that only needs to prove the
 * registry can fail to be written asks for a short window instead of waiting
 * the whole one out. On Windows, renaming onto a folder a locked `~/.forge`
 * left behind is transient contention, so without this the failure path costs
 * 2.5 s of blocking retries plus a holder probe every time it is exercised.
 */
function registryWriteOptions(retryBudgetMs: number | undefined): AtomicWriteOptions {
  return retryBudgetMs === undefined ? {} : { retryBudgetMs };
}

/** Parse the registry, or say it is no registry at all. A torn file (a crash
 *  between the temp write and the rename, a hand edit) reads as empty, and so
 *  does one that parses as JSON but carries a shape this build cannot use: the
 *  next install rebuilds it, and the cost is one file left undeleted.
 *  Nothing is logged here on purpose: this module ships in the
 *  `vscode:uninstall` bundle, which has no `vscode` module and so no logger. */
function parseRegistry(raw: string): NoteFileRecord[] | undefined {
  const json = parseJson(raw);
  if (!json.ok) return undefined;
  const parsed = RegistrySchema.safeParse(json.value);
  if (!parsed.success) return undefined;
  // Rebuilt field by field instead of handed through: an entry from another
  // Forge build may carry keys this one has never seen, and every caller below
  // expects a `NoteFileRecord`, nothing more.
  return parsed.data.files.map((entry) =>
    entry.exclude === undefined || entry.exclude === null
      ? { path: entry.path, created: entry.created }
      : { path: entry.path, created: entry.created, exclude: entry.exclude },
  );
}

/** The recorded files, or none: a missing file, invalid JSON or a shape this
 *  build does not recognise all read as an empty registry. */
export function readNoteFiles(registryPath: string): NoteFileRecord[] {
  try {
    return parseRegistry(fs.readFileSync(registryPath, 'utf8')) ?? [];
  } catch {
    return [];
  }
}

/** What `recordNoteFiles` may act on: the records, or the reason it must not write. */
type RegistryRead = { ok: true; records: NoteFileRecord[] } | { ok: false; reason: string };

/** The registry as a change to it is allowed to see it — a record, or either
 *  removal. Unlike `readNoteFiles`, a read that fails (a locked file, EACCES,
 *  EPERM) or a registry a newer Forge build wrote (`version` above this build's)
 *  is a refusal: the write that follows would replace records this build cannot
 *  see, and the removal that follows would delete the map that names the files
 *  still to clean. A missing file, or a folder in its place, holds no records.
 *  Anything else `parseRegistry` rejects reads as empty, as it always has. */
function readRegistryForChange(registryPath: string): RegistryRead {
  let raw: string;
  try {
    raw = fs.readFileSync(registryPath, 'utf8');
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'EISDIR') return { ok: true, records: [] };
    return { ok: false, reason: errorMessage(error) };
  }
  const json = parseJson(raw);
  if (json.ok && isJsonObject(json.value) && typeof json.value.version === 'number') {
    const version = json.value.version;
    if (version > REGISTRY_VERSION)
      return { ok: false, reason: `written by a newer Forge (registry version ${version})` };
  }
  return { ok: true, records: parseRegistry(raw) ?? [] };
}

/** The statuses that mean "a section or an import file of ours is in there".
 *  `skipped` (a symlink, a file that appeared under us) and `error` say nothing
 *  Forge would act on, so they are not recorded. */
const RECORDED_STATUSES = new Set(['created', 'appended', 'replaced', 'unchanged']);

/** Register files and preserve each file's original `created` and exclude ownership flags.
 * Return write failure for the caller to report; `retryBudgetMs` bounds this write's retry window.
 * Refuses rather than overwrites a registry it could not read or that a newer Forge build wrote:
 * it returns the reason and writes nothing, so the earlier records survive.
 */
export function recordNoteFiles(
  registryPath: string,
  results: readonly { path: string; status: string; exclude?: NoteExcludeTarget }[],
  retryBudgetMs?: number,
): string | undefined {
  const read = readRegistryForChange(registryPath);
  if (!read.ok) return `could not read agent note files in ${registryPath}: ${read.reason}`;
  const existing = read.records;
  const byPath = new Map(existing.map((record) => [record.path, record]));
  for (const result of results) {
    if (!RECORDED_STATUSES.has(result.status)) continue;
    const filePath = path.resolve(result.path);
    const previous = byPath.get(filePath);
    const created = previous?.created === true || result.status === 'created';
    const exclude = result.exclude ?? previous?.exclude;
    byPath.set(
      filePath,
      exclude ? { path: filePath, created, exclude } : { path: filePath, created },
    );
  }
  const files = [...byPath.values()].sort((left, right) =>
    left.path === right.path ? 0 : left.path < right.path ? -1 : 1,
  );
  const before = existing
    .slice()
    .sort((left, right) => (left.path === right.path ? 0 : left.path < right.path ? -1 : 1));
  if (JSON.stringify(before) === JSON.stringify(files)) return undefined;
  try {
    fs.mkdirSync(path.dirname(registryPath), { recursive: true });
    writeFileAtomicSync(registryPath, registryText(files), registryWriteOptions(retryBudgetMs));
    return undefined;
  } catch (error) {
    // The registry write is lost: the next removal will not know this file is
    // Forge's, so it is left undeleted.
    return `could not record agent note files in ${registryPath}: ${describeError(error)}`;
  }
}

/** What removing the note from one file did. `skill-removed` is the folder case:
 *  a skill folder Forge installed (`agentSkillInstall.ts`), marked as its own and
 *  deleted whole rather than searched for a marked section. */
type NoteRemovalStatus =
  | 'removed'
  | 'deleted'
  | 'skill-removed'
  | 'none'
  | 'skipped'
  | 'error'
  /** The registry itself could not be rewritten; `path` is the registry. */
  | 'registry-error';

export interface NoteRemovalResult {
  path: string;
  status: NoteRemovalStatus;
  reason?: string;
}

/** Remove only Forge-owned text or skill folders marked `.forge-managed`.
 * Preserve user content and never write a file without a Forge marker.
 */
export function removeNoteFromFile(filePath: string, created: boolean): NoteRemovalResult {
  try {
    const stats = fs.lstatSync(filePath);
    if (stats.isDirectory() && fs.existsSync(path.join(filePath, SKILL_MARKER_FILE))) {
      // Forge's own skill folder, marker and all: `force: false` so an unexpected
      // failure (a permission, a folder that vanished under us) is reported and
      // the registry entry stays, rather than reading as "nothing to do".
      fs.rmSync(filePath, { recursive: true, force: false });
      return { path: filePath, status: 'skill-removed' };
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
      // A link or a folder named AGENTS.md may hold no note at all, and the
      // mesh-off start warns on every `skipped`: read through it first, so only
      // a note behind the link is worth warning about. Nothing is written here.
      let linked: string;
      try {
        linked = fs.readFileSync(filePath, 'utf8');
      } catch {
        // A folder, a junction, a dangling link: no content, so no note.
        return { path: filePath, status: 'none' };
      }
      if (removeAgentMeshSections(linked).status === 'none')
        return { path: filePath, status: 'none' };
      return { path: filePath, status: 'skipped', reason: 'not a regular file' };
    }
    const content = fs.readFileSync(filePath, 'utf8');
    if (created && content === AGENTS_MD_IMPORT_FILE_CONTENT) {
      // A `CLAUDE.md` Forge created holds nothing but the `@AGENTS.md` line.
      fs.unlinkSync(filePath);
      return { path: filePath, status: 'deleted' };
    }
    const removal = removeAgentMeshSections(content);
    if (removal.status === 'none') return { path: filePath, status: 'none' };
    if (removal.status === 'lone-marker') {
      return {
        path: filePath,
        status: 'skipped',
        reason: 'a lone forge-agent-mesh marker; left as it is',
      };
    }
    if (created && removal.content.trim() === '') {
      fs.unlinkSync(filePath);
      return { path: filePath, status: 'deleted' };
    }
    writeFileAtomicSync(filePath, removal.content);
    return { path: filePath, status: 'removed' };
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { path: filePath, status: 'none' };
    return { path: filePath, status: 'error', reason: errorMessage(error) };
  }
}

/** Outcomes that mean the registry entry is spent, whether or not the file went. */
const SPENT_STATUSES = new Set<NoteRemovalStatus>(['removed', 'deleted', 'skill-removed', 'none']);

/** What a removal returns when the registry could not be read: the records are
 *  unknown, so nothing named in them was touched, and the map is left for a
 *  later run. Deleting it would orphan every file in it — other workspaces'
 *  note files, the user-wide skills, and each file's exclude line — for good.
 *  `did` says what this call still managed without the records, because the two
 *  removals manage different things. */
function registryReadRefusal(registryPath: string, reason: string, did: string): NoteRemovalResult {
  return {
    path: registryPath,
    status: 'registry-error',
    reason: `${did}; the registry was left as it is: ${reason}`,
  };
}

/** Rewrite the registry with `kept`, or remove the file when nothing is kept.
 *  A failure comes back as a `registry-error` result for the caller to report.
 *  `retryBudgetMs` is the removal path's copy of the same option `recordNoteFiles`
 *  takes: production passes nothing, a test that only needs this write to fail
 *  passes a short budget. */
function rewriteRegistry(
  registryPath: string,
  kept: readonly NoteFileRecord[],
  retryBudgetMs?: number,
): NoteRemovalResult[] {
  try {
    if (!kept.length) fs.rmSync(registryPath, { force: true });
    else writeFileAtomicSync(registryPath, registryText(kept), registryWriteOptions(retryBudgetMs));
    return [];
  } catch (error) {
    // The registry is left stale: it still names files Forge has already
    // removed, so a later reader believes work remains.
    return [{ path: registryPath, status: 'registry-error', reason: describeError(error) }];
  }
}

/** The registry entries still worth remembering, once `results` are spent. */
function remainingRecords(
  records: readonly NoteFileRecord[],
  results: readonly NoteRemovalResult[],
): NoteFileRecord[] {
  const statuses = new Map(results.map((result) => [result.path, result.status] as const));
  return records.filter((record) => {
    const status = statuses.get(record.path);
    return status === undefined || !SPENT_STATUSES.has(status);
  });
}

/**
 * Take Forge's exclude line out of the exclude file for every record this run
 * spent, and report a failure to do so on the note result it belongs to.
 *
 * No git is asked: the pattern and the file it lives in were recorded when the
 * line was written, so an uninstall cleans up after itself even with no git on
 * PATH. A leftover line is not worth failing the uninstall for — the note, which
 * is the part agents read, is already gone — but it is named, because an exclude
 * file the owner opens should not hold a mystery. This never throws.
 */
function withExcludeRemovals(
  results: readonly NoteRemovalResult[],
  records: readonly NoteFileRecord[],
): NoteRemovalResult[] {
  const excludes = new Map<string, NoteExcludeTarget>();
  for (const record of records) if (record.exclude) excludes.set(record.path, record.exclude);
  return results.map((result) => {
    const exclude = SPENT_STATUSES.has(result.status) ? excludes.get(result.path) : undefined;
    if (exclude === undefined) return result;
    try {
      removeExcludeLine(exclude);
    } catch (error) {
      return { ...result, reason: `exclude: ${errorMessage(error)}` };
    }
    return result;
  });
}

/** Remove Forge sections from workspace instructions; delete only files the registry says Forge created.
 * `retryBudgetMs` applies only to the final registry rewrite.
 * A registry this build could not read (or that a newer build wrote) is left as it is: the note
 * sections still come out of the workspace files, but nothing recorded in that registry is touched.
 */
export function removeWorkspaceAgentNotes(
  roots: readonly string[],
  registryPath: string,
  retryBudgetMs?: number,
): NoteRemovalResult[] {
  const read = readRegistryForChange(registryPath);
  const records = read.ok ? read.records : [];
  const createdByPath = new Map(records.map((record) => [record.path, record.created]));
  const results = withExcludeRemovals(
    roots.flatMap((root) =>
      AGENT_INSTRUCTION_FILE_NAMES.map((name) => {
        const filePath = path.resolve(root, name);
        return removeNoteFromFile(filePath, createdByPath.get(filePath) === true);
      }),
    ),
    records,
  );
  return [
    ...results,
    ...(read.ok
      ? rewriteRegistry(registryPath, remainingRecords(records, results), retryBudgetMs)
      : [
          registryReadRefusal(
            registryPath,
            read.reason,
            'this workspace’s files were cleaned, but nothing else the registry records was touched',
          ),
        ]),
  ];
}

/** Remove Forge sections from registered files, including user-wide copies.
 * Keep inaccessible files in the registry with their refusal reason; budget applies only to registry rewrite.
 * A registry that could not be read, or that a newer build wrote, answers with that reason alone and
 * is left on disk, so its records still name the files a later run can clean.
 */
export function removeRecordedAgentNotes(
  registryPath: string,
  retryBudgetMs?: number,
): NoteRemovalResult[] {
  const read = readRegistryForChange(registryPath);
  if (!read.ok)
    return [
      registryReadRefusal(registryPath, read.reason, 'nothing the registry records was removed'),
    ];
  const records = read.records;
  const results = withExcludeRemovals(
    records.map((record) => removeNoteFromFile(record.path, record.created)),
    records,
  );
  return [
    ...results,
    ...rewriteRegistry(registryPath, remainingRecords(records, results), retryBudgetMs),
  ];
}
