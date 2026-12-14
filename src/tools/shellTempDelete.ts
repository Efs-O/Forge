/**
 * The `<workspace>/.forge/tmp` carve-out for a recursive shell delete.
 *
 * `rm -rf .forge/tmp/scratch` is the single largest source of owner cards in an
 * attended Clanker run, and it deletes nothing the owner can miss: the folder is
 * Forge's own scratch space, created on demand, and every file in it is one a
 * previous turn wrote. This module answers one question about one such command —
 * may the gate downgrade it from a deny-list stop to an ordinary owner gate? —
 * and it answers it on the filesystem, which is why it lives in the gate layer
 * and not in `shellPolicy.ts`, whose classification stays pure.
 *
 * The preconditions are strict on purpose, and every one of them fails closed:
 * a command this module cannot read end-to-end keeps the card it always had.
 *
 * Accepted residual limit: this is a check-then-run. Between the `realpath` here
 * and the `rm` the shell runs, the folder can be swapped for a junction, and
 * nothing here can stop that. The carve-out is scoped to one folder under the
 * workspace, so the window is a scratch-directory race, not a security boundary.
 */
import * as fs from 'fs/promises';
import * as path from 'path';
import { workspaceTempDir } from './deleteSafety';
import { rdeleteTargetsFor } from './shellRdeleteKey';
import { normalizePathForMatch } from './secretPaths';
import { baseProgram, type ShellKind } from './shellCommandTokens';
import { extractHeredocs } from './shellHeredoc';
import { nestedShellCommands } from './shellNestedBlocks';
import { parseCommand } from './shellCommandParse';

/** Programs that move the folder the next command resolves against. A `cd` in
 *  front of the delete means the targets were written against a folder this
 *  check cannot know, so the whole carve-out is off. */
const FOLDER_MOVE_PROGRAMS = new Set(['cd', 'pushd', 'popd', 'set-location', 'sl']);

/** The programs a recursive-delete rule can match. When the single statement's
 *  program is one of these, no script file was read, so `shellScriptFiles.ts`
 *  has nothing to hide behind it. */
const DELETE_PROGRAMS = new Set(['rm', 'rd', 'rmdir', 'del', 'remove-item', 'ri']);

/** Entries a tree scan may visit before it gives up and fails closed. Scratch
 *  trees are small; a target this file cannot walk in one pass is not scratch. */
const MAX_SCAN_ENTRIES = 2_000;

export interface TempDeleteStatementCheck {
  shell: ShellKind;
  home?: string;
  platform?: NodeJS.Platform;
  cwd?: string;
}

/**
 * The targets of a command that is nothing but one recursive delete, or
 * `undefined` when it is anything else. Pure: no filesystem reads.
 *
 * What has to hold, in order: one top-level statement, no separators (`&&`,
 * `||`, `;`, `|`, `&`), no redirection, no here-document, no nested block
 * (`bash -c`, `$(…)`, a backtick), no folder-move program, the statement's
 * program is a delete program, and `rdeleteTargetsFor` resolves every target
 * statically (so no `$var`, `%VAR%`, glob or unknown switch).
 */
export function singleStatementDeleteTargets(
  command: string,
  check: TempDeleteStatementCheck,
): readonly string[] | undefined {
  const shell = check.shell;
  const heredocs = extractHeredocs(command, shell);
  if (heredocs.unterminated !== undefined || heredocs.bodies.length > 0) return undefined;
  const parsed = parseCommand(command, shell);
  if (parsed.statements.length !== 1) return undefined;
  if (parsed.separators.length > 0 || parsed.redirects.length > 0) return undefined;
  if (nestedShellCommands(command, shell).length > 0) return undefined;
  const statement = parsed.statements[0];
  if (statement === undefined || statement.length === 0) return undefined;
  const platform = check.platform ?? process.platform;
  const folded = statement.map((token) => token.toLowerCase());
  if (!DELETE_PROGRAMS.has(baseProgram(folded[0] ?? ''))) return undefined;
  if (folded.some((token) => FOLDER_MOVE_PROGRAMS.has(baseProgram(token)))) return undefined;
  return rdeleteTargetsFor(statement, {
    ...(check.home ? { home: check.home } : {}),
    ...(check.platform ? { platform } : {}),
    ...(check.cwd ? { cwd: check.cwd } : {}),
  });
}

/** `lstat` without following a link: `missing` when the path is not there,
 *  `reparse` for a symlink or junction, `ok` otherwise. */
async function lstatKind(target: string): Promise<'missing' | 'reparse' | 'ok'> {
  try {
    const stats = await fs.lstat(target);
    return stats.isSymbolicLink() ? 'reparse' : 'ok';
  } catch {
    return 'missing';
  }
}

/** Is `candidate` below `root` and not the root itself? Both sides arrive in the
 *  shared match form, so the separator boundary and the case fold are the same
 *  ones the approval-key matcher uses. */
function strictlyInsideMatched(root: string, candidate: string): boolean {
  if (candidate === root) return false;
  const base = root.endsWith('/') ? root : `${root}/`;
  return candidate.startsWith(base);
}

/** Walks `realTarget` (already known not to be a link) looking for a link inside
 *  it. Fails closed: an unreadable folder or a tree bigger than the cap answers
 *  `true`, meaning "there might be one", which keeps the card. */
async function treeContainsReparsePoint(realTarget: string): Promise<boolean> {
  const queue = [realTarget];
  let visited = 0;
  while (queue.length > 0) {
    const folder = queue.pop();
    if (folder === undefined) continue;
    let entries;
    try {
      entries = await fs.readdir(folder, { withFileTypes: true });
    } catch {
      return true;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > MAX_SCAN_ENTRIES) return true;
      if (entry.isSymbolicLink()) return true;
      if (entry.isDirectory()) queue.push(path.join(folder, entry.name));
    }
  }
  return false;
}

/**
 * True only when every target of this single-statement delete is a real folder
 * strictly inside `<workspace>/.forge/tmp`, with no link anywhere on the way
 * down. `targets` arrives in the match form `rdeleteTargetsFor` returns; both
 * sides are resolved with the same `fs.promises.realpath`, because mixing the
 * async resolver with `realpathSync.native` disagrees about Windows 8.3 short
 * paths and would call the same folder two different things.
 */
export async function targetsAreTempOnly(
  targets: readonly string[],
  workspaceRoot: string | undefined,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (targets.length === 0 || workspaceRoot === undefined) return false;
  const tempRoot = workspaceTempDir(workspaceRoot);
  if ((await lstatKind(tempRoot)) !== 'ok') return false;
  let realTemp: string;
  try {
    realTemp = await fs.realpath(tempRoot);
  } catch {
    return false;
  }
  const matchedTemp = normalizePathForMatch(realTemp, platform);
  for (const target of targets) {
    if ((await lstatKind(target)) !== 'ok') return false;
    let realTarget: string;
    try {
      realTarget = await fs.realpath(target);
    } catch {
      return false;
    }
    if (!strictlyInsideMatched(matchedTemp, normalizePathForMatch(realTarget, platform)))
      return false;
    if (await treeContainsReparsePoint(realTarget)) return false;
  }
  return true;
}

/**
 * The gate's one call: does this command qualify for the carve-out?
 */
export async function tempDeleteCarveoutApplies(
  command: string,
  workspaceRoot: string | undefined,
  check: TempDeleteStatementCheck,
): Promise<boolean> {
  const targets = singleStatementDeleteTargets(command, check);
  if (targets === undefined) return false;
  return targetsAreTempOnly(targets, workspaceRoot, check.platform ?? process.platform);
}
