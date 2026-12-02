import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  AGENT_NOTE_END,
  AGENT_NOTE_START,
  NOTE_STATE_ANCHOR,
  buildAgentMeshNote,
  type AgentMeshNoteFacts,
} from '../agentMesh/bus/agentMeshNote';
import { noteFilesRegistryPath, readNoteFiles } from '../agentMesh/bus/agentNoteRemoval';
import { refreshIntoOneFile } from './agentMeshNoteSetup';
import { userNoteFiles } from './agentUserNote';

/**
 * `Forge: Update Agent Notes in All Workspaces`: rewrite the marked agent-note
 * block in every file the note registry names, not just this window's.
 *
 * Why a command and not a start: a workspace whose mesh is off runs
 * `removeWorkspaceAgentNotes`, never a refresh (`workspaceBootstrap.ts`), and a
 * workspace nobody has opened since the template changed is not running at all.
 * Both keep an old block — the long one with the whole bus how-to, before
 * `docs/plans/AGENT_SKILLS_PLAN.md` phase 3 moved that text into the
 * `forge-agent-bus` skill. The registry (`~/.forge/agent-bus/note-files.json`)
 * is the list of everywhere Forge wrote, so it is the list to walk;
 * `workspaceState` cannot be read for another window's workspace.
 *
 * The facts a note needs — bus folder, config path, what is switched on — come
 * from the block that is already in the file, not from this window's config: a
 * note in another workspace describes that workspace, and the config here would
 * describe this one. Only the bus folder is today's, because it is machine-wide.
 * A block with no State/Config line is skipped rather than rebuilt from facts
 * this window invented.
 *
 * Text outside the markers is never touched: the writer is
 * `refreshIntoOneFile`, the same one the start-time refresh uses.
 */

export const UPDATE_ALL_NOTES_COMMAND = 'forge.agentMesh.updateAllNotes';

/** What one registry entry ended up doing. `replaced` and `unchanged` are what
 *  the owner expects to see; `skipped` and `error` carry the reason. */
export type UpdateAllNotesStatus = 'replaced' | 'unchanged' | 'skipped' | 'error';

export interface UpdateAllNotesResult {
  path: string;
  status: UpdateAllNotesStatus;
  reason?: string | undefined;
}

/** The `Config: \`…\`.` line of an old block, as the note should state it again.
 *  Greedy up to the backtick that closes the path, because the user-wide copy
 *  states two places (`…\`, else \`~/.forge/config.yaml`) and a non-greedy match
 *  would cut that in half. */
const CONFIG_LINE = /^Config: `(.+)`\.\s/mu;

/** The first complete marked section, or undefined when the file holds none. */
function firstBlock(content: string): string | undefined {
  const start = content.indexOf(AGENT_NOTE_START);
  if (start < 0) return undefined;
  const end = content.indexOf(AGENT_NOTE_END, start + AGENT_NOTE_START.length);
  if (end < 0) return undefined;
  return content.slice(start, end);
}

/** The facts an old block already records. `busDir` is today's, because the bus
 *  folder is machine-wide and every workspace's note names the same one. */
function factsFromBlock(block: string, busDir: string): AgentMeshNoteFacts | undefined {
  const stateLine = block.split(/\r?\n/u).find((line) => line.startsWith(NOTE_STATE_ANCHOR));
  if (stateLine === undefined) return undefined;
  const meshState = stateLine.slice(NOTE_STATE_ANCHOR.length).trim();
  const config = CONFIG_LINE.exec(block);
  if (meshState === '' || config === null) return undefined;
  return { busDir, configPath: config[1] as string, meshState };
}

/**
 * Rewrite the marked block in every note file the registry names.
 *
 * `home` is a parameter (never `os.homedir()` inside the walk) so a test owns
 * both the registry and the two user files it lists, and the operator's real
 * profile is never opened. A registry entry that is a folder — a CLI-agent skill
 * — is not a note file and is left to the skill installer.
 */
export function updateAllAgentNotes(
  registryPath: string,
  home: string,
  busDir: string,
): UpdateAllNotesResult[] {
  const userFiles = new Set(userNoteFiles(home).map((target) => path.resolve(target.path)));
  const results: UpdateAllNotesResult[] = [];
  for (const record of readNoteFiles(registryPath)) {
    let content: string;
    try {
      const stats = fs.statSync(record.path);
      if (!stats.isFile()) continue; // a skill folder: the installer owns it
      content = fs.readFileSync(record.path, 'utf8');
    } catch (error) {
      results.push({
        path: record.path,
        status: 'error',
        reason: `could not read it: ${(error as Error).message}`,
      });
      continue;
    }
    const block = firstBlock(content);
    if (block === undefined) {
      results.push({
        path: record.path,
        status: 'skipped',
        reason: 'no marked section: the owner removed it, and this command does not re-add it',
      });
      continue;
    }
    const facts = factsFromBlock(block, busDir);
    if (facts === undefined) {
      results.push({
        path: record.path,
        status: 'skipped',
        reason: 'old block has no State/Config line',
      });
      continue;
    }
    const scope = userFiles.has(path.resolve(record.path)) ? 'user' : 'workspace';
    const written = refreshIntoOneFile(record.path, buildAgentMeshNote(facts, scope));
    results.push({
      path: record.path,
      status: asUpdateStatus(written.status),
      reason: written.reason,
    });
  }
  return results;
}

/** A refresh status in the shape this command reports. `created` and `appended`
 *  cannot happen here — a file only reaches the registry by having a marked
 *  section, and `refreshIntoOneFile` never adds one — so anything the writer
 *  actually wrote reads as `replaced`. */
function asUpdateStatus(
  status: 'created' | 'appended' | 'replaced' | 'unchanged' | 'skipped' | 'error',
): UpdateAllNotesStatus {
  if (status === 'unchanged') return 'unchanged';
  if (status === 'skipped') return 'skipped';
  if (status === 'error') return 'error';
  return 'replaced';
}

/** The one message the command shows: what changed, what was already right, and
 *  what was left alone with the reason. Paths are absolute — the owner is being
 *  told about other workspaces, so a basename would not find the file. */
export function describeUpdateAllNotes(results: readonly UpdateAllNotesResult[]): string {
  const list = (status: UpdateAllNotesStatus): string[] =>
    results.filter((result) => result.status === status).map((result) => result.path);
  const skipped = results
    .filter((result) => result.status === 'skipped' || result.status === 'error')
    .map((result) => `${result.path} (${result.reason})`);
  const replaced = list('replaced');
  const unchanged = list('unchanged');
  const parts: string[] = [];
  if (replaced.length) parts.push(`updated the agent note in ${replaced.join('; ')}`);
  if (unchanged.length) parts.push(`already current in ${unchanged.length} file(s)`);
  if (skipped.length) parts.push(`left ${skipped.join('; ')}`);
  if (!parts.length) return 'Forge found no agent-note file to update.';
  return `Forge ${parts.join('. ')}.`;
}

export interface UpdateAllAgentNotesCommandDeps {
  /** Today's agent-bus folder, spelled as a note spells it. */
  getBusDir: () => string;
}

/** Register `Forge: Update Agent Notes in All Workspaces`. Needs no folder, so
 *  `bootstrapWorkspace` registers it above the no-folder return. */
export function registerUpdateAllAgentNotesCommand(
  context: vscode.ExtensionContext,
  deps: UpdateAllAgentNotesCommandDeps,
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(UPDATE_ALL_NOTES_COMMAND, async () => {
      const results = updateAllAgentNotes(noteFilesRegistryPath(), os.homedir(), deps.getBusDir());
      const message = describeUpdateAllNotes(results);
      if (results.some((result) => result.status === 'error')) {
        void vscode.window.showWarningMessage(message);
      } else {
        void vscode.window.showInformationMessage(message);
      }
    }),
  );
}
