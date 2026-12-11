import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { createHash } from 'crypto';
import {
  AGENTS_MD_IMPORT_FILE_CONTENT,
  AGENT_INSTRUCTION_FILE_NAMES,
  agentNoteTargetFiles,
  applyAgentMeshNote,
  buildAgentMeshNote,
  hasAgentsMdImportLine,
} from '../agentMesh/bus/agentMeshNote';
import { busPaths } from '../agentMesh/bus/agentBus';
import {
  noteFilesRegistryPath,
  readNoteFiles,
  recordNoteFiles,
  removeWorkspaceAgentNotes,
} from '../agentMesh/bus/agentNoteRemoval';
import {
  addExcludeLine,
  decideNoteWrite,
  NOTE_SKIP_IMPORT_PARENT,
  type NoteExcludeTarget,
} from '../agentMesh/bus/agentNoteGit';
import { discoverWorkspaceRepositoryRoots } from '../llm/ForgeInstructionsLoader';
import type { ForgeConfig } from '../config/types';
import { writeFileAtomicSync } from '../util/atomicWrite';
import { errorMessage } from '../util/describeError';
import { errorCode } from '../util/errorCode';

/** Refresh the marked workspace note on activation; install it only on command, and remove it when the mesh is disabled. */

/** Re-runs the install on demand. Registered from `workspaceBootstrap.ts`,
 *  which is where the config is already in hand. */
const AGENT_NOTE_COMMAND = 'forge.agentMesh.installNote';

/** workspaceState markers. `.v1` so a changed rule starts fresh rather than
 *  inheriting a decision made under an older one. */
export const NOTE_INSTALLED_MARKER = 'forge.agentMesh.noteInstalled.v1';
/** The hash of the note this workspace was last given (phase B row C9 of
 *  `docs/plans/AGENT_DOCS_GAP_AUDIT_PLAN.md`). It is what makes a template
 *  change reach a workspace that already has a note: without it the note is
 *  forever the version the first start wrote. Stored only after the writes, so
 *  a crash leaves the old hash and the refresh repeats with the same text. */
export const NOTE_HASH_MARKER = 'forge.agentMesh.noteHash.v1';

/** sha256 of the rendered note, markers included. Compared, never shown. */
export function hashAgentMeshNote(note: string): string {
  return createHash('sha256').update(note, 'utf8').digest('hex');
}

/**
 * What a start should do about this workspace's note: refresh it, or nothing.
 *
 * `install` is gone. Forge no longer creates a note or appends one to a file
 * that has none: the AI setup agent asks the user first, and the palette
 * command writes it when the user says yes. So a start only ever replaces a
 * section that is already there — which is also how an older build's long note
 * becomes the short one.
 *
 * A workspace that was never given a note (`recordedInstalled` false) is left
 * alone, even when its files hold a marked section the user pasted by hand:
 * that text is theirs, and a start is not the moment to decide about it. The
 * one exception is a workspace installed before the hash existed, where the
 * marker is the only proof Forge wrote here.
 */
export function planNoteInstall(
  recordedInstalled: boolean,
  recordedHash: string | undefined,
  currentHash: string,
): 'refresh' | 'none' {
  if (!recordedInstalled) return 'none';
  if (recordedHash === undefined) return 'refresh';
  return recordedHash === currentHash ? 'none' : 'refresh';
}

/** What one file ended up doing. `skipped` and `error` carry the reason. */
export interface AgentMeshNoteFileResult {
  path: string;
  status: 'created' | 'appended' | 'replaced' | 'unchanged' | 'skipped' | 'error';
  reason?: string;
  /** The file's own markers could not be paired, so nothing was written and the
   *  bytes are the owner's to repair. It matters beyond the reason text: the
   *  stored note hash is how Forge answers "nothing left to do", so a run that
   *  gave up on a torn file may not carry it — once the owner repairs the
   *  markers, the refresh has to come back. Ordinary skips (no file, no marked
   *  section, only the `@AGENTS.md` import) are decisions, not unfinished work,
   *  and do carry it. */
  torn?: true;
  /** The exclude pattern Forge added for this file, when it added (or found)
   *  one. The registry keeps it so the line can be taken out again with the
   *  note, without asking git anything at uninstall time. */
  exclude?: NoteExcludeTarget;
}

/** May this run remember the note's hash, which is Forge's answer to "nothing
 *  left to do here"? Nothing may have failed, and nothing may have been left
 *  alone because its markers could not be paired: a torn file is unfinished
 *  work, and storing the hash would mean a repaired file was never refreshed.
 *  Both the start and the palette command settle the question here, so the two
 *  cannot drift apart. */
export function mayRememberNoteHash(results: readonly AgentMeshNoteFileResult[]): boolean {
  return results.every((result) => result.status !== 'error' && result.torn !== true);
}

/** The agent-bus folder as every note, skill and MCP path spells it (F6: the
 *  note has to say what is on, and writing the note must not enable anything).
 *  Paths are shown with `/` even on Windows: a code span that mixes `\` and
 *  `/` (a joined folder plus a template-appended `/README.md`) is two spellings
 *  of one path, and an agent copying it has to guess which one its shell takes.
 *  `/` is accepted by bash, PowerShell and the Node APIs alike. This is the one
 *  place that spelling is made; every caller takes the value from here. */
export function agentBusDirForPaths(): string {
  return busPaths().root.replaceAll('\\', '/');
}

/** Reads one instruction file, telling absence apart from a symlink and from a
 *  failed read. A symlink is skipped rather than written through: an atomic
 *  write replaces the link with a regular file, which would silently break a
 *  repository that keeps one `AGENTS.md` and symlinks `CLAUDE.md` to it. */
function readInstructionFile(filePath: string): {
  content?: string;
  absent?: boolean;
  skipped?: string;
  error?: string;
} {
  try {
    const stats = fs.lstatSync(filePath);
    if (stats.isSymbolicLink()) {
      return { skipped: 'a symlink; Forge will not turn it into a regular file' };
    }
    if (!stats.isFile()) return { skipped: 'not a regular file' };
    return { content: fs.readFileSync(filePath, 'utf8') };
  } catch (err) {
    const code = errorCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { absent: true };
    return { error: `${code ?? 'read failed'}: ${errorMessage(err)}` };
  }
}

/** Write content we have already decided on, with the same error reporting. */
function writeNoteContent(filePath: string, content: string): AgentMeshNoteFileResult {
  try {
    writeFileAtomicSync(filePath, content);
  } catch (err) {
    return { path: filePath, status: 'error', reason: `write failed: ${errorMessage(err)}` };
  }
  return { path: filePath, status: 'replaced' };
}

/** Writes the section into one file, leaving everything outside it alone.
 *  Exported for `src/vscode/agentUserNote.ts`, which writes the same section
 *  into the user's own files through the same symlink and atomic-write rules.
 *  A file whose markers are torn is reported and left byte for byte as it is. */
export function installIntoOneFile(filePath: string, note: string): AgentMeshNoteFileResult {
  const read = readInstructionFile(filePath);
  if (read.skipped) return { path: filePath, status: 'skipped', reason: read.skipped };
  if (read.error) return { path: filePath, status: 'error', reason: read.error };
  const applied = applyAgentMeshNote(read.content, note);
  if (applied.status === 'torn')
    return { path: filePath, status: 'skipped', reason: applied.reason, torn: true };
  if (applied.status === 'unchanged') return { path: filePath, status: 'unchanged' };
  try {
    writeFileAtomicSync(filePath, applied.content);
  } catch (err) {
    return { path: filePath, status: 'error', reason: `write failed: ${errorMessage(err)}` };
  }
  return { path: filePath, status: applied.status };
}

/** Does this root's `CLAUDE.md` already import `AGENTS.md`? An unreadable or
 *  symlinked file answers `false`, which puts it in the plan as a section write
 *  — where `readInstructionFile` then reports the skip it really deserves. */
function claudeImportsAgentsMd(root: string): boolean {
  try {
    return hasAgentsMdImportLine(fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8'));
  } catch {
    return false;
  }
}

/** Create a `CLAUDE.md` holding only the `@AGENTS.md` import line.
 *
 *  It never overwrites: the plan said the file was absent, so a file that is
 *  here now (a checkout, another agent, a race) is one Forge did not create and
 *  will not replace. A file that already holds exactly that line is the content
 *  Forge would have written, so it reports `unchanged`. */
function writeAgentNoteImportFile(filePath: string): AgentMeshNoteFileResult {
  const read = readInstructionFile(filePath);
  if (read.skipped) return { path: filePath, status: 'skipped', reason: read.skipped };
  if (read.error) return { path: filePath, status: 'error', reason: read.error };
  if (read.content !== undefined) {
    if (read.content === AGENTS_MD_IMPORT_FILE_CONTENT)
      return { path: filePath, status: 'unchanged' };
    return {
      path: filePath,
      status: 'skipped',
      reason: 'a file appeared after the plan; Forge will not overwrite it',
    };
  }
  try {
    writeFileAtomicSync(filePath, AGENTS_MD_IMPORT_FILE_CONTENT);
  } catch (err) {
    return { path: filePath, status: 'error', reason: `write failed: ${errorMessage(err)}` };
  }
  return { path: filePath, status: 'created' };
}

/** Is this path a file the note could go into? The one existence question the
 *  writer asks twice (which files exist, and whether an untracked file is
 *  already here), and the answer that decides "create it" versus "leave it". */
function isNoteFilePresent(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** One file's answer to "may Forge write its note into this file?", kept in
 *  `agentNoteGit.ts` with the rest of the git rule. This is the one question it
 *  cannot answer for itself: whether the registry says Forge created the file.
 *  Paths are compared the way the registry stores them — resolved. */
function wasCreatedNoteFile(registryPath: string, filePath: string): boolean {
  const resolved = path.resolve(filePath);
  return readNoteFiles(registryPath).some((record) => record.created && record.path === resolved);
}

/** Add Forge's exclude line before the file it names is created or written, so a
 *  crash in between leaves an ignored path that does not exist yet rather than a
 *  note file git could commit. Failing to add the line is a refusal to write:
 *  without it, the write is exactly what the rule forbids. */
function writeWithExclude(
  filePath: string,
  exclude: NoteExcludeTarget | undefined,
  write: () => AgentMeshNoteFileResult,
): AgentMeshNoteFileResult {
  if (exclude === undefined) return write();
  try {
    addExcludeLine(exclude);
  } catch (error) {
    return { path: filePath, status: 'error', reason: `exclude: ${errorMessage(error)}` };
  }
  return { ...write(), exclude };
}

/** Install the note in eligible repository roots; avoid duplicate imports and files the repository may commit. */
export function installAgentMeshNote(
  roots: readonly string[],
  registryPath: string,
): AgentMeshNoteFileResult[] {
  const results: AgentMeshNoteFileResult[] = [];
  const note = buildAgentMeshNote();
  for (const root of roots) {
    const existing = AGENT_INSTRUCTION_FILE_NAMES.filter((name) =>
      isNoteFilePresent(path.join(root, name)),
    );
    const plan = agentNoteTargetFiles(existing, claudeImportsAgentsMd(root));
    let agentsSkipped = false;
    for (const target of plan) {
      const filePath = path.join(root, target.name);
      if (target.write === 'import' && agentsSkipped) {
        results.push({ path: filePath, status: 'skipped', reason: NOTE_SKIP_IMPORT_PARENT });
        continue;
      }
      const decision = decideNoteWrite(root, target.name, (candidate) =>
        wasCreatedNoteFile(registryPath, candidate),
      );
      if (!decision.write) {
        results.push({ path: filePath, status: 'skipped', reason: decision.reason });
        // A `CLAUDE.md` that would be an import of the skipped `AGENTS.md` is
        // worth creating only while that file is getting the note. When git
        // itself would not answer, this file's own answer says nothing about
        // `CLAUDE.md`, so the loop asks git again instead of guessing here.
        if (target.name === 'AGENTS.md' && decision.gitUnreachable !== true) agentsSkipped = true;
        continue;
      }
      results.push(
        writeWithExclude(filePath, decision.exclude, () =>
          target.write === 'import'
            ? writeAgentNoteImportFile(filePath)
            : installIntoOneFile(filePath, note),
        ),
      );
    }
  }
  return results;
}

/** The answers a refresh can reach before it decides whether to write: nothing
 *  to do and why, or the exact content the file would hold. `torn` is kept apart
 *  from an ordinary `skip` because it is unfinished work: the owner's markers
 *  cannot be paired, so the hash that says "nothing left to do" must not be
 *  stored. Reading the file first is what keeps `.git/info/exclude` clean: the
 *  exclude line belongs to a note that is really being written, not to a file
 *  that turned out to hold no marked section. */
type RefreshPlan =
  | { outcome: 'write'; content: string }
  | { outcome: 'unchanged' }
  | { outcome: 'skip'; reason: string }
  | { outcome: 'torn'; reason: string }
  | { outcome: 'error'; reason: string };

function planRefresh(filePath: string, note: string): RefreshPlan {
  const read = readInstructionFile(filePath);
  if (read.skipped) return { outcome: 'skip', reason: read.skipped };
  if (read.error) return { outcome: 'error', reason: read.error };
  if (read.absent) return { outcome: 'skip', reason: 'no file; a refresh never creates one' };
  if (read.content === AGENTS_MD_IMPORT_FILE_CONTENT) {
    return {
      outcome: 'skip',
      reason: 'only the `@AGENTS.md` import: the section lives in the file it imports',
    };
  }
  const applied = applyAgentMeshNote(read.content, note);
  if (applied.status === 'torn') return { outcome: 'torn', reason: applied.reason };
  if (applied.status === 'appended')
    return {
      outcome: 'skip',
      reason: 'no marked section: the owner removed it, and a refresh does not re-add it',
    };
  if (applied.status === 'unchanged') return { outcome: 'unchanged' };
  return { outcome: 'write', content: applied.content };
}

/** The result a plan that writes nothing earns. The caller has already taken
 *  the `write` case out, so this takes what is left of the plan. */
function plannedSkip(
  filePath: string,
  plan: Exclude<RefreshPlan, { outcome: 'write' }>,
): AgentMeshNoteFileResult {
  if (plan.outcome === 'unchanged') return { path: filePath, status: 'unchanged' };
  if (plan.outcome === 'error') return { path: filePath, status: 'error', reason: plan.reason };
  if (plan.outcome === 'torn')
    return { path: filePath, status: 'skipped', reason: plan.reason, torn: true };
  return { path: filePath, status: 'skipped', reason: plan.reason };
}

/** Replace the section in one file that already holds one; never create, never
 *  append. The one file-level refresh, shared by the workspace note and the
 *  user-wide copy, so "a refresh is replace-only" is one rule and not two.
 *  A file whose markers are torn is skipped with the pairing problem as its
 *  reason, so a half-deleted section never has the user's own lines eaten. */
export function refreshIntoOneFile(filePath: string, note: string): AgentMeshNoteFileResult {
  const plan = planRefresh(filePath, note);
  if (plan.outcome !== 'write') return plannedSkip(filePath, plan);
  return writeNoteContent(filePath, plan.content);
}

/** Refresh only an existing complete marked section; never create or append, and skip user-owned files. */
export function refreshAgentMeshNote(
  roots: readonly string[],
  registryPath: string,
): AgentMeshNoteFileResult[] {
  const note = buildAgentMeshNote();
  const results: AgentMeshNoteFileResult[] = [];
  for (const root of roots) {
    for (const name of AGENT_INSTRUCTION_FILE_NAMES) {
      const filePath = path.join(root, name);
      // Read the file and settle what would be written before asking git
      // anything: a file that holds no marked section, or holds one already up
      // to date, gains neither a write nor an exclude line.
      const plan = planRefresh(filePath, note);
      if (plan.outcome !== 'write') {
        results.push(plannedSkip(filePath, plan));
        continue;
      }
      const decision = decideNoteWrite(root, name, (candidate) =>
        wasCreatedNoteFile(registryPath, candidate),
      );
      if (!decision.write) {
        results.push({ path: filePath, status: 'skipped', reason: decision.reason });
        continue;
      }
      results.push(
        writeWithExclude(filePath, decision.exclude, () =>
          writeNoteContent(filePath, plan.content),
        ),
      );
    }
  }
  return results;
}

/** The sentence for the log or the toast: what changed, in the user's words. */
export function describeAgentMeshNoteInstall(results: readonly AgentMeshNoteFileResult[]): string {
  const changed = results.filter((r) => r.status === 'created' || r.status === 'appended');
  const updated = results.filter((r) => r.status === 'replaced');
  const names = (items: readonly AgentMeshNoteFileResult[]): string =>
    [...new Set(items.map((r) => path.basename(r.path)))].join(' and ');
  const parts: string[] = [];
  if (changed.length) parts.push(`added its agent note to ${names(changed)}`);
  if (updated.length) parts.push(`refreshed the marked section in ${names(updated)}`);
  if (!parts.length) {
    const unchanged = results.filter((r) => r.status === 'unchanged');
    if (unchanged.length)
      return `The agent note is already in ${names(unchanged)} — nothing changed.`;
    return 'Nothing to write: every file was skipped or failed.';
  }
  return `Forge ${parts.join(' and ')}. Turning off "Talk to Forge" (agent_bus.enabled) removes workspace notes only; the copy in your own files stays until you uninstall Forge, which removes every one.`;
}

export interface AgentMeshNoteCommandDeps {
  getConfig: () => ForgeConfig;
}

/** `Forge: Set Up Agent Note`: the install a start no longer does, on demand,
 *  so the note can be written after the user said yes, refreshed after a config
 *  change, or re-added after the user removed it. */
export function registerAgentMeshNoteCommand(
  context: vscode.ExtensionContext,
  deps: AgentMeshNoteCommandDeps,
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(AGENT_NOTE_COMMAND, async () => {
      const config = deps.getConfig();
      const roots = await discoverRoots();
      if (!roots.length) {
        void vscode.window.showInformationMessage(
          'Forge: no folder is open, so there is no workspace to write the note into.',
        );
        return;
      }
      if (config.agent_bus?.enabled !== true) {
        // Off is the note's way out, the same removal `bootstrapWorkspace` runs
        // on a start: the note instructs agents to message chats that no longer
        // listen, so leaving it behind is the defect, not the fallback.
        const removed = removeWorkspaceAgentNotes(roots, noteFilesRegistryPath());
        const gone = removed.filter((r) => r.status === 'removed' || r.status === 'deleted');
        if (gone.length) {
          await clearNoteMarkers(context);
          const names = [...new Set(gone.map((r) => path.basename(r.path)))].join(' and ');
          void vscode.window.showInformationMessage(
            `Forge removed its agent note from ${names} because the agent mesh is off (agent_bus: { enabled: false }).`,
          );
        } else {
          void vscode.window.showInformationMessage(
            'The agent mesh is off and this workspace holds no Forge agent note. Set `agent_bus: { enabled: true }` first.',
          );
        }
        return;
      }
      const results = installAgentMeshNote(roots, noteFilesRegistryPath());
      const recordError = recordNoteFiles(noteFilesRegistryPath(), results);
      // Marked after the writes, exactly as a start marks them: without this the
      // workspace would answer `none` forever and never see a later note change.
      // One rule for both paths, so a torn file here cannot leave the workspace
      // marked done the way a failed write does.
      if (mayRememberNoteHash(results)) {
        await context.workspaceState.update(NOTE_INSTALLED_MARKER, true);
        await context.workspaceState.update(
          NOTE_HASH_MARKER,
          hashAgentMeshNote(buildAgentMeshNote()),
        );
      }
      const message = describeAgentMeshNoteInstall(results);
      const failures = results.filter((r) => r.status === 'error');
      if (recordError) void vscode.window.showWarningMessage(`Forge: ${recordError}`);
      if (failures.length) {
        void vscode.window.showWarningMessage(
          `${message} Could not write: ${failures.map((f) => `${path.basename(f.path)} (${f.reason})`).join('; ')}`,
        );
      } else {
        void vscode.window.showInformationMessage(message);
      }
    }),
  );
}

/** Both markers go: this workspace no longer holds a Forge note, so a later
 *  start answers `none` instead of going looking for a section that is gone. A
 *  start never puts one back — that is `Forge: Set Up Agent Note`, or the AI
 *  setup agent after the owner says yes. */
async function clearNoteMarkers(context: vscode.ExtensionContext): Promise<void> {
  await context.workspaceState.update(NOTE_INSTALLED_MARKER, undefined);
  await context.workspaceState.update(NOTE_HASH_MARKER, undefined);
}

/** The roots to write into: the same set `workspaceBootstrap` uses, so the
 *  note lands in the repository the FORGE.md went into. */
async function discoverRoots(): Promise<string[]> {
  const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!workspace) return [];
  return discoverWorkspaceRepositoryRoots(workspace);
}
