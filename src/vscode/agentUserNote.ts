import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { buildAgentMeshNote, type AgentMeshNoteFacts } from '../agentMesh/bus/agentMeshNote';
import { noteFilesRegistryPath, recordNoteFiles } from '../agentMesh/bus/agentNoteRemoval';
import {
  describeSkillInstall,
  installCliSkills,
  type SkillInstallResult,
} from '../agentMesh/bus/agentSkillInstall';
import {
  describeAgentMeshNoteInstall,
  installIntoOneFile,
  refreshIntoOneFile,
  type AgentMeshNoteFileResult,
} from './agentMeshNoteSetup';

/**
 * The user-wide copy of the agent note: the same marked section, in the three
 * places a coding agent reads before any workspace is in play — `~/.claude/
 * CLAUDE.md` for Claude Code, `~/.codex/AGENTS.md` for Codex, and
 * `~/.gemini/config/GEMINI.md` for Antigravity (verified 2026-12-02: both the
 * `agy` CLI and the Antigravity IDE load that file; `~/.gemini/GEMINI.md` is
 * Gemini CLI's own and Forge never reads or writes it).
 *
 * Why it exists: the workspace note only reaches an agent that opens a Forge
 * workspace. A Claude Code, Codex or Antigravity session started somewhere else
 * (a scratch folder, a home directory, a clone Forge never bootstrapped) never
 * sees it and so never learns it can message, steer or stop a Forge chat. All
 * three files get the section — they are different agents' user files, so the
 * `@AGENTS.md` import trick that keeps a workspace's `CLAUDE.md` from holding
 * the text twice has nothing to do here.
 *
 * One of the three is a guest. `~/.claude/` and `~/.codex/` are created when
 * missing, because running this command is the consent; `~/.gemini/config/` is
 * the agent's to have made, so Forge writes into it only when it already exists
 * and reports `skipped` otherwise — a machine with Gemini CLI alone (whose file
 * is `~/.gemini/GEMINI.md`, next door) is not turned into one that has
 * Antigravity, and a skipped target is never recorded, so an uninstall owes
 * nothing there.
 *
 * The text is workspace-neutral: it cannot name one workspace's config file or
 * mesh state, because it is read in all of them, so those two facts are fixed
 * strings (`userNoteFacts`) and the note says where to look instead.
 *
 * It is a command, never an automatic write, and it has no control-server route
 * and no `forge.sh` verb on purpose: a bus token is a thing an agent already
 * holds, and letting it put lasting instructions into the owner's own files is
 * a privilege the mesh was never given. The only automatic write here is the
 * refresh on a start, and that replaces text only where the markers already are
 * — running Forge is not consent to write into a home folder.
 */

/** `Forge: Add Agent Note to My User Files`. */
export const USER_NOTE_COMMAND = 'forge.agentMesh.installUserNote';

/** One place the user-wide note goes, and whether Forge may create its folder.
 *  `createFolder: false` is the guest case: the folder is the agent's to have
 *  made, so writing into it is fine and inventing it is not. */
export interface UserNoteTarget {
  path: string;
  createFolder: boolean;
}

/** The user-wide instruction files, one per agent CLI, under `homeDir`.
 *  `homeDir` is a parameter rather than `os.homedir()` so the tests can pass a
 *  temporary folder and never touch the operator's own files. */
export function userNoteFiles(homeDir: string): UserNoteTarget[] {
  return [
    { path: path.join(homeDir, '.claude', 'CLAUDE.md'), createFolder: true },
    { path: path.join(homeDir, '.codex', 'AGENTS.md'), createFolder: true },
    // Antigravity's user-wide rules file, read by both its CLI and its IDE.
    // `~/.gemini/` is Gemini CLI's home and `~/.gemini/config/` Antigravity's,
    // so Forge creates neither and writes only into the second when it exists.
    { path: path.join(homeDir, '.gemini', 'config', 'GEMINI.md'), createFolder: false },
  ];
}

/**
 * The facts for the user-wide copy. `busDir` is the real, machine-wide agent-bus
 * folder, spelled exactly as the workspace copy spells it; the two facts a
 * workspace note answers for itself are fixed here, because this copy is not in
 * any workspace and cannot say what one's config holds.
 */
export function userNoteFacts(busDir: string): AgentMeshNoteFacts {
  return {
    busDir,
    // The template already wraps this token in one pair of backticks, so the
    // value carries only the second pair: the line reads
    // Config: `<workspace>/.forge/config.yaml`, else `~/.forge/config.yaml`.
    configPath: '<workspace>/.forge/config.yaml`, else `~/.forge/config.yaml',
    meshState:
      "this is the user-wide copy; each workspace's own note records that workspace's settings.",
  };
}

/** `mkdir -p`, with the reason it failed instead of the throw. */
function ensureFolder(folder: string): string | undefined {
  try {
    fs.mkdirSync(folder, { recursive: true });
    return undefined;
  } catch (err) {
    return `could not create ${folder}: ${(err as Error).message}`;
  }
}

/** Is this folder here and a folder? A missing one, and one that is a regular
 *  file, both answer `false`: the caller may not write under either. */
function isDirectory(folder: string): boolean {
  try {
    return fs.statSync(folder).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Write the section into the user files, creating each file when missing and
 * adding beside whatever the owner already had in them. A `createFolder` target
 * gets its folder made too; the guest target is skipped with the reason when its
 * folder is not there. The symlink and regular-file checks are the workspace
 * note's (`installIntoOneFile`): a `~/.claude/CLAUDE.md` that is a link to a
 * file the owner keeps elsewhere is reported, not replaced by a regular file.
 */
export function installUserNote(
  homeDir: string,
  facts: AgentMeshNoteFacts,
): AgentMeshNoteFileResult[] {
  const note = buildAgentMeshNote(facts, 'user');
  return userNoteFiles(homeDir).map((target) => {
    if (target.createFolder) {
      const failed = ensureFolder(path.dirname(target.path));
      if (failed) return { path: target.path, status: 'error', reason: failed };
    } else if (!isDirectory(path.dirname(target.path))) {
      return { path: target.path, status: 'skipped', reason: 'Antigravity not installed' };
    }
    return installIntoOneFile(target.path, note);
  });
}

/**
 * On a start: replace the section in each user file that already holds one.
 *
 * A file that is missing, or that holds no complete marked section, is never
 * created and never appended to — the owner ran the command once, or they did
 * not, and a start is not the moment to change their mind for them. That
 * includes the guest target: a refresh asks nothing of `~/.gemini/config/`, so
 * a machine without Antigravity installed gains no file here either.
 */
export function refreshUserNote(
  homeDir: string,
  facts: AgentMeshNoteFacts,
): AgentMeshNoteFileResult[] {
  const note = buildAgentMeshNote(facts, 'user');
  return userNoteFiles(homeDir).map((target) => refreshIntoOneFile(target.path, note));
}

export interface AgentUserNoteCommandDeps {
  /** The agent-bus folder as the note should spell it. `agentMeshNoteFacts`
   *  owns that spelling (forward slashes on Windows), so the caller hands the
   *  value down rather than this module rebuilding it. */
  getBusDir: () => string;
  /** The installed extension's own folder, where `resources/skills/` and
   *  `resources/agent-skills/` live. Handed down for the same reason: this
   *  module does not know the extension path, and guessing it would install
   *  from the wrong place. */
  getExtensionRoot: () => string;
}

/** The one message the command shows: what it wrote, what it left alone and
 *  why, and whether a registry write failed. Extracted so a test can pin the
 *  exact text. A `skipped` target — `Antigravity not installed`, a symlink — is
 *  information inside this string, not a warning: only a failed write, a failed
 *  skill install or a lost registry entry moves the command to
 *  `showWarningMessage`. */
export function formatUserNoteCommandMessage(
  results: readonly AgentMeshNoteFileResult[],
  skills: readonly SkillInstallResult[],
  recordErrors: readonly string[],
): string {
  return `${describeAgentMeshNoteInstall(results)} Files: ${results
    .map(
      (result) => `${result.path} (${result.status}${result.reason ? `: ${result.reason}` : ''})`,
    )
    .join(
      '; ',
    )}. ${describeSkillInstall(skills)}${recordErrors.map((error) => ` Forge ${error}.`).join('')}`;
}

/** `Forge: Add Agent Note to My User Files`: the user-wide install, on demand.
 *  Needs no folder, so it is registered above `bootstrapWorkspace`'s no-folder
 *  return, like the desktop-bridge commands. The CLI-agent skills travel with
 *  the note (`docs/plans/AGENT_SKILLS_PLAN.md` § 3.6): the owner who ran this
 *  command asked for the agent-mesh instructions, and the skill that holds the
 *  verbs is the rest of them. */
export function registerAgentUserNoteCommand(
  context: vscode.ExtensionContext,
  deps: AgentUserNoteCommandDeps,
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(USER_NOTE_COMMAND, async () => {
      const busDir = deps.getBusDir();
      const results = installUserNote(os.homedir(), userNoteFacts(busDir));
      // Recorded so an uninstall can take the note out of the owner's own files:
      // no workspace start may do it, because another workspace's mesh may be on.
      const noteRecordError = recordNoteFiles(noteFilesRegistryPath(), results);
      const skills = installCliSkills(os.homedir(), deps.getExtensionRoot(), busDir);
      const skillRecordError = recordNoteFiles(noteFilesRegistryPath(), skills);
      const recordErrors = [noteRecordError, skillRecordError].filter(
        (error): error is string => error !== undefined,
      );
      const message = formatUserNoteCommandMessage(results, skills, recordErrors);
      if (
        recordErrors.length ||
        results.some((result) => result.status === 'error') ||
        skills.some((result) => result.status === 'error')
      ) {
        void vscode.window.showWarningMessage(message);
      } else {
        void vscode.window.showInformationMessage(message);
      }
    }),
  );
}
