import * as fs from 'fs';
import { errorMessage } from '../util/describeError';
import type { RegisteredTool, ToolHandlerContext } from './ToolRegistry';
import { stringArg } from './toolArgs';
import { defaultWorkspaceRoot, resolveRealWorkspacePath } from '../util/WorkspacePaths';
import {
  applyEol,
  describeEditMiss,
  dominantEol,
  findAllEditMatches,
  findIndentShiftedMatch,
  type EditMatch,
} from './editMatch';
import {
  agentWriteOptions,
  delayedWriteNote,
  writeFileAtomic,
  type ExpectedFileState,
} from '../util/atomicWrite';
import { guardTipsWrite, tipsWriteNote } from './tipsWriteGuard';
import { withFileLengthWarning, type FileLengthWarningGetter } from './fileLengthWarning';
import { NO_PROBLEM_WATCHER, withProblemNote, type ProblemWatcher } from './editDiagnostics';
import { guardNulFreeText } from './writeTextGuard';
import { errorCode } from '../util/errorCode';

// ── edit_file ──────────────────────────────────────────────────────────────────
//
// One edit per call, in the argument names every agent tool set uses
// (`docs/plans/STANDARD_TOOL_SHAPES_PLAN.md`, rule 1 and note F). The batch
// form (`edits[]`) is gone: several edits are several calls, and file
// mutations already execute in call order (`sidebar/toolDispatch/ToolDispatchParallel.ts`),
// so a dependent edit sees what its predecessor wrote. An old-shape call is
// refused before anything else runs (`argumentAliases.ts`
// `retiredShapeRefusal`), so nothing here reads `path`, `old_str`, `new_str`
// or `edits`.

/** Reads `replace_all` without coercion so callers that skip preflight cannot silently change a truthy string into a partial replacement. */
function replaceAllValue(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') {
    throw new Error(`edit_file: replace_all must be true or false, not ${JSON.stringify(value)}.`);
  }
  return value;
}

function readEditTargetFile(
  targetPath: string,
  requestedPath: string,
  workspaceRoot: string | undefined,
): { content: string; fileState: ExpectedFileState } {
  try {
    const stat = fs.statSync(targetPath);
    const fileState: ExpectedFileState = {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
    };
    const content = fs.readFileSync(targetPath, 'utf8');
    const afterRead = fs.statSync(targetPath);
    if (
      afterRead.size !== fileState.size ||
      afterRead.mtimeMs !== fileState.mtimeMs ||
      afterRead.ctimeMs !== fileState.ctimeMs
    ) {
      throw new Error('file changed while it was being read; re-read and retry');
    }
    return { content, fileState };
  } catch (err) {
    if (errorCode(err) === 'ENOENT') {
      throw new Error(
        `edit_file: no file at ${targetPath} (the path "${requestedPath}" resolved against the workspace root ${workspaceRoot}). edit_file changes an existing file only: to create it, use write_file; to look for it, search with the shell (rg --files), or load_tool_group "files" for find_files.`,
      );
    }
    throw new Error(`edit_file: cannot read file — ${errorMessage(err)}`);
  }
}

function planEditReplacements(
  content: string,
  requestedPath: string,
  oldStr: string,
  newStr: string,
  replaceAll: boolean,
): { chosen: EditMatch[]; inserted: string; adjusted: string } {
  // One scan answers both "where is it" and "how many copies are there", so
  // the ambiguity refusal below and the replace_all decision come from the
  // same look. Inserted text takes the file's own line ending, so an edit
  // never leaves a CRLF file with stray LF lines.
  const eol = dominantEol(content);
  const copies = findAllEditMatches(content, oldStr);
  const shiftedMatch =
    copies.length === 0 ? findIndentShiftedMatch(content, oldStr, newStr) : undefined;
  const found: EditMatch[] = copies.length ? copies : shiftedMatch ? [shiftedMatch] : [];
  if (found.length === 0) {
    throw new Error(
      `edit_file: old_string not found in file — the text must match exactly, ` +
        'apart from line endings, which are ignored. The file may have changed since you read ' +
        'it. No changes were written.' +
        describeEditMiss(content, oldStr),
    );
  }
  const adjusted = shiftedMatch
    ? ` (indentation adjusted by ${shiftedMatch.shift > 0 ? '+' : ''}${shiftedMatch.shift} at line ${shiftedMatch.line})`
    : '';
  // A repeated anchor used to be written straight through: an anchor as
  // short as `});` landed on the first of 18 copies, inside the wrong
  // block, and the old result named the other copies only after the bytes
  // had landed. Claude Code's Edit — the shape this tool copies — refuses a
  // non-unique match, so this does the same, before anything is built.
  if (found.length > 1 && !replaceAll) {
    throw new Error(
      `edit_file: old_string appears ${found.length} times in ${requestedPath} ` +
        `(lines ${copyLineList(content, found)}), so the edit is ambiguous and nothing ` +
        'was written. Add surrounding lines to old_string until it matches once, or set ' +
        'replace_all: true to replace every copy.',
    );
  }
  // Past that refusal there is never more than one copy to choose from
  // without `replace_all`: this is every non-overlapping copy, in ascending
  // order, when `replace_all` is set, and the single match otherwise.
  const chosen = replaceAll ? found : found.slice(0, 1);
  const inserted = applyEol(shiftedMatch ? shiftedMatch.newStr : newStr, eol);
  return { chosen, inserted, adjusted };
}

function applyEditReplacements(
  before: string,
  chosen: readonly EditMatch[],
  inserted: string,
  abortSignal: AbortSignal | undefined,
): { updated: string; seams: ReplaceSeam[] } {
  // Build the result and seam line numbers in one pass, then report every joined seam.
  const seams: ReplaceSeam[] = [];
  const pieces: string[] = [];
  let cursor = 0;
  let built = 0; // length of the text emitted so far, in the finished string
  let newlines = 0; // '\n' in that same prefix
  for (const [seen, match] of chosen.entries()) {
    if (seen !== 0 && seen % ABORT_CHECK_MATCHES === 0 && abortSignal?.aborted) {
      throw new Error(
        'edit_file: cancelled during a long replace_all, before anything was written.',
      );
    }
    const piece = before.slice(cursor, match.index);
    const pieceNewlines = countNewlines(piece);
    const lineStart = newlines + pieceNewlines + 1;
    const start = built + piece.length;
    pieces.push(piece, inserted);
    built = start + inserted.length;
    newlines += pieceNewlines + countNewlines(inserted);
    seams.push({ match, start, end: built, lineStart, lineEnd: newlines + 1 });
    cursor = match.index + match.length;
  }
  pieces.push(before.slice(cursor));
  return { updated: pieces.join(''), seams };
}

function formatEditSummary(
  requestedPath: string,
  before: string,
  updated: string,
  chosenCount: number,
  seams: readonly ReplaceSeam[],
  adjusted: string,
): string {
  const joins: string[] = [];
  for (const seam of seams) {
    const replaced = before.slice(seam.match.index, seam.match.index + seam.match.length);
    const joinedLine = lineJoinedBy(
      updated,
      seam.start,
      seam.end,
      replaced,
      seam.lineStart,
      seam.lineEnd,
    );
    if (joinedLine !== undefined) joins.push(`line ${joinedLine}`);
  }
  const joined =
    joins.length > 0
      ? `\nWarning: the replacement removed a line break, so two lines are now one (${joins.join('; ')}). ` +
        'If that was not intended, re-read that line and put the line break back.'
      : '';
  return chosenCount > 1
    ? `Replaced ${chosenCount} occurrences in ${requestedPath}${adjusted}${joined}`
    : `Replaced in ${requestedPath}${adjusted}${joined}`;
}

async function runEditFile(
  args: Record<string, unknown>,
  context: ToolHandlerContext | undefined,
  extraRoots: () => readonly string[],
  lengthWarning: FileLengthWarningGetter,
  watchProblems: ProblemWatcher,
): Promise<string> {
  const workspaceRoot = defaultWorkspaceRoot();
  const requestedPath = stringArg(args, 'file_path', 'edit_file');
  const filepath = await resolveRealWorkspacePath(requestedPath, workspaceRoot, {
    allowMissing: true,
    extraRoots: extraRoots(),
  });
  const oldStr = args['old_string'];
  const newStr = args['new_string'];
  if (typeof oldStr !== 'string' || typeof newStr !== 'string') {
    throw new Error('edit_file: old_string and new_string must both be strings.');
  }
  // A NUL here is an escape the model meant as source text; the whole call is
  // refused before the file is read, so nothing is written.
  guardNulFreeText('edit_file', newStr);
  const replaceAll = replaceAllValue(args['replace_all']);

  const { content, fileState } = readEditTargetFile(filepath, requestedPath, workspaceRoot);
  const { chosen, inserted, adjusted } = planEditReplacements(
    content,
    requestedPath,
    oldStr,
    newStr,
    replaceAll,
  );
  const { updated, seams } = applyEditReplacements(content, chosen, inserted, context?.abortSignal);
  const text = formatEditSummary(requestedPath, content, updated, chosen.length, seams, adjusted);

  // Snapshot before the write, so "what is new" can only mean "what this
  // edit introduced"; the wait happens after it, once, with the call's
  // abortSignal so a Stop returns the result at once. Awaiting it here also
  // loads the document into the language service BEFORE the bytes change,
  // which is what turns "nothing reported on this file" into a real answer.
  const watch = await watchProblems(filepath);
  // The tips table is injected into every prompt, so a second copy of a line
  // costs the prompt twice: refused here, on the bytes about to land.
  guardTipsWrite(filepath, updated, content);
  let contentionNote = '';
  await writeFileAtomic(
    filepath,
    updated,
    agentWriteOptions(context?.abortSignal, { expected: fileState }, (report) => {
      contentionNote = delayedWriteNote(report);
    }),
  );
  // A partly-applied call still grew the file, so the line count is said
  // for it too: the agent needs to know before its next edit, not after.
  const note = watch ? await watch.settle(context?.abortSignal) : '';
  return withFileLengthWarning(
    withProblemNote(
      text + tipsWriteNote(filepath, content) + (contentionNote ? `\n${contentionNote}` : ''),
      note,
    ),
    filepath,
    lengthWarning(),
  );
}

export function makeEditFileTool(
  extraRoots: () => readonly string[] = () => [],
  lengthWarning: FileLengthWarningGetter = () => undefined,
  watchProblems: ProblemWatcher = NO_PROBLEM_WATCHER,
): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'edit_file',
        description:
          'Replace old_string with new_string in a file. old_string must match exactly, ' +
          'including whitespace, and appear once: if it appears more than once the edit is ' +
          'refused and the refusal lists the line of each copy, so add surrounding lines or ' +
          'set replace_all: true to replace every occurrence. Several edits to one file are ' +
          'several calls, sent in order. Lines print as `N|text`; copy only the text after ' +
          'the first `|`.',
        parameters: {
          type: 'object',
          properties: {
            file_path: {
              type: 'string',
              description:
                'File path (absolute or workspace-relative). Shell cd/cwd does not change the file-tool root. Use an absolute path for another worktree.',
            },
            old_string: {
              type: 'string',
              description: 'Exact string to find (whitespace-sensitive).',
            },
            new_string: {
              type: 'string',
              description: 'Replacement string.',
            },
            replace_all: {
              type: 'boolean',
              description:
                'Replace every occurrence of old_string. Without it, old_string must appear exactly once.',
            },
          },
          required: ['file_path', 'old_string', 'new_string'],
          additionalProperties: false,
        },
      },
    },
    permission: 'write',
    mutation: {
      paths: (args) => (typeof args['file_path'] === 'string' ? [args['file_path']] : []),
      showDiff: true,
    },
    handler: (args, context) =>
      runEditFile(args, context, extraRoots, lengthWarning, watchProblems),
  };
}

/**
 * Where one replacement sits in the text being built: its offsets in the
 * finished string and the 1-based lines on each side of it, both counted in
 * the same pass that built the text, so a replace_all can name its seams
 * without re-scanning the file for each one.
 */
interface ReplaceSeam {
  match: EditMatch;
  start: number;
  end: number;
  lineStart: number;
  lineEnd: number;
}

/** Matches between cancellable checks: 2,000 replacements is well under a second. */
const ABORT_CHECK_MATCHES = 2_000;

/** '\n' in a piece, so line numbers come from one pass over the file. */
function countNewlines(text: string): number {
  let count = 0;
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) count++;
  return count;
}

/** Copies whose line numbers the ambiguity refusal names, before it says `…`. */
const AMBIGUOUS_LINES_LISTED = 10;

/**
 * `1, 3, 5` — the line each copy of `old_string` starts on, so the model can
 * tell which block it meant and widen its anchor from what it sees instead of
 * guessing. A copy's line is 1 plus the '\n' before its offset. Only the named
 * copies are counted: a repeated anchor in a large file can have thousands, and
 * the refusal is the 10 lines the model can act on.
 */
function copyLineList(content: string, found: readonly EditMatch[]): string {
  const shown = found.slice(0, AMBIGUOUS_LINES_LISTED);
  const lines = shown.map((match) => countNewlines(content.slice(0, match.index)) + 1);
  return lines.join(', ') + (found.length > shown.length ? ', …' : '');
}

/** Returns the 1-based line where a replacement joined text on both sides by dropping a boundary newline; deleting whole lines is not a join. */
function lineJoinedBy(
  updated: string,
  start: number,
  end: number,
  replaced: string,
  lineAtStart: number,
  lineAtEnd: number,
): number | undefined {
  const isBreak = (char: string | undefined): boolean => char === '\n' || char === '\r';
  if (replaced.endsWith('\n') && end > 0 && end < updated.length) {
    if (!isBreak(updated[end - 1]) && !isBreak(updated[end])) return lineAtEnd;
  }
  if (/^\r?\n/.test(replaced) && start > 0 && start < updated.length) {
    if (!isBreak(updated[start - 1]) && !isBreak(updated[start])) return lineAtStart;
  }
  return undefined;
}
