/**
 * Which files Forge wrote the agent note into, and how they get it back out.
 *
 * The note in a workspace's `AGENTS.md` / `CLAUDE.md` and the user-wide copy in
 * `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md` and `~/.gemini/config/GEMINI.md`
 * are instructions to a coding agent. Left behind they read as standing
 * instructions from a program that is gone: an agent follows `forge.sh`, waits
 * on an answer that never comes, or reports a bridge that no longer exists. So
 * Forge removes its sections in two situations an install cannot leave to the
 * owner:
 *
 * - the mesh is switched off (`agent_bus: { enabled: false }`) — the note tells
 *   agents to message chats that no longer listen;
 * - Forge is uninstalled — `vscode:uninstall` runs this module's
 *   `removeRecordedAgentNotes` through `src/uninstall.ts`.
 *
 * The user-wide copy can only be removed on uninstall: another workspace on the
 * machine may still have its mesh on, and that workspace's start is the only
 * thing that knows.
 *
 * Removal needs to know which files Forge wrote, because "delete the file" is
 * only safe when nothing else is in it and Forge is the one who put it there.
 * `note-files.json` under `~/.forge/agent-bus` records that, one entry per path,
 * written after every install or refresh. It covers two kinds of thing: the
 * instruction files the marked section went into, and — since the CLI-agent
 * skills shipped (`agentSkillInstall.ts`) — the skill folders Forge copied into
 * `~/.claude/skills/` and `~/.agents/skills/`, which are removed whole. It is a
 * convenience, not a promise: a file Forge wrote before the registry existed is
 * still cleaned up (its section goes, its content stays), and a torn registry
 * costs one missed deletion rather than breaking anything.
 *
 * This module deliberately imports nothing that reaches `vscode`: the uninstall
 * script runs after the extension is gone, with no extension host to ask.
 */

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
import { describeError } from '../../util/describeError';

/** One recorded file: where it is, whether Forge created it, and — when Forge
 *  made git ignore it — the exclude line to take back out with it. */
export interface NoteFileRecord {
  path: string;
  created: boolean;
  exclude?: NoteExcludeTarget;
}

const REGISTRY_VERSION = 1;

/**
 * The shape a registry entry has to carry before any reader will use the file.
 *
 * `note-files.json` is written by every VS Code window on this machine, and the
 * one that reads it may be another Forge build — or the uninstall script, run
 * with no extension host after an update. So the record is validated, not cast:
 * a file that parses as JSON but holds a `created` of `"yes"`, a `path` of a
 * number, or an `exclude` half-written by a crash, is read exactly like one that
 * is not JSON at all — no registry, and the next install rebuilds it. Unknown
 * keys are allowed and dropped; they belong to the build that wrote them.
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
 *  next install rebuilds it, and the cost is one file left undeleted. */
function parseRegistry(raw: string): NoteFileRecord[] | undefined {
  let candidate: unknown;
  try {
    candidate = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const parsed = RegistrySchema.safeParse(candidate);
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

/** The statuses that mean "a section or an import file of ours is in there".
 *  `skipped` (a symlink, a file that appeared under us) and `error` say nothing
 *  Forge would act on, so they are not recorded. */
const RECORDED_STATUSES = new Set(['created', 'appended', 'replaced', 'unchanged']);

/**
 * Add this install's files to the registry.
 *
 * `created` is what a later removal is allowed to act on, and it is only ever
 * set by the run that made the file: a later `appended`/`replaced`/`unchanged`
 * for the same path keeps the `created: true` already recorded, so an
 * `AGENTS.md` Forge created is still deletable after a refresh touched it. The
 * same holds for `exclude`: a run that did not need to write the line (because
 * git already ignores the file) keeps the line the earlier run recorded, so
 * there is always exactly one owner of the pattern to take it out again.
 *
 * Returns why the registry write failed, or undefined when it was written (or
 * needed no write). The caller reports it: this module also runs in the
 * uninstall bundle, which may not import the vscode-bound logger.
 *
 * `retryBudgetMs` shortens the rename-retry window of this one write. Production
 * passes nothing and keeps the writer's 2.5 s; a caller that only needs to prove
 * the registry can fail to be written passes a short budget so the failure path
 * is not a 2.5 s wait.
 */
export function recordNoteFiles(
  registryPath: string,
  results: readonly { path: string; status: string; exclude?: NoteExcludeTarget }[],
  retryBudgetMs?: number,
): string | undefined {
  const existing = readNoteFiles(registryPath);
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
export type NoteRemovalStatus =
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

/**
 * Take Forge's section out of one file, or delete one skill folder.
 *
 * Deleting is the narrow case: only a file Forge created, holding nothing but
 * Forge's text, goes away. Everything else is a rewrite of the same file, and a
 * file that never had a marker is not opened for writing at all.
 *
 * A folder is the other narrow case. `agentSkillInstall.ts` records the skill
 * folders it copies into `~/.claude/skills/` and `~/.agents/skills/`, and a
 * folder that carries its `.forge-managed` marker is Forge's to delete whole. A
 * folder without the marker is somebody else's — the owner's, or another tool's —
 * so it falls through to the non-file branch below, which never writes.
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
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { path: filePath, status: 'none' };
    return { path: filePath, status: 'error', reason: (error as Error).message };
  }
}

/** Outcomes that mean the registry entry is spent, whether or not the file went. */
const SPENT_STATUSES = new Set<NoteRemovalStatus>(['removed', 'deleted', 'skill-removed', 'none']);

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
  return records.filter(
    (record) => !SPENT_STATUSES.has(statuses.get(record.path) as NoteRemovalStatus),
  );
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
      return { ...result, reason: `exclude: ${(error as Error).message}` };
    }
    return result;
  });
}

/**
 * Remove Forge's section from the instruction files of these workspace roots.
 *
 * `created` comes from the registry, so an unrecorded file — one written by an
 * older Forge that had no registry, or by another tool entirely — loses its
 * section but keeps its file. A file that is not here is a `none`, which is just
 * as spent: the workspace is clean either way.
 *
 * `retryBudgetMs` reaches only the registry rewrite at the end; production
 * passes nothing and keeps the writer's 2.5 s rename-retry budget.
 */
export function removeWorkspaceAgentNotes(
  roots: readonly string[],
  registryPath: string,
  retryBudgetMs?: number,
): NoteRemovalResult[] {
  const records = readNoteFiles(registryPath);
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
    ...rewriteRegistry(registryPath, remainingRecords(records, results), retryBudgetMs),
  ];
}

/**
 * Remove Forge's section from every file the registry names — the uninstall
 * path, which is the only one that reaches the user-wide copies.
 *
 * A file Forge could not touch (a symlink, a permission it was not given) stays
 * in the registry with its reason, so the next uninstall — or a human reading
 * the file — can see what is still outstanding.
 *
 * `retryBudgetMs` reaches only the registry rewrite at the end; `runUninstall`
 * passes nothing, so a real uninstall keeps the writer's 2.5 s budget.
 */
export function removeRecordedAgentNotes(
  registryPath: string,
  retryBudgetMs?: number,
): NoteRemovalResult[] {
  const records = readNoteFiles(registryPath);
  const results = withExcludeRemovals(
    records.map((record) => removeNoteFromFile(record.path, record.created)),
    records,
  );
  return [
    ...results,
    ...rewriteRegistry(registryPath, remainingRecords(records, results), retryBudgetMs),
  ];
}
