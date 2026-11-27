import * as fs from 'fs';
import type { RegisteredTool } from './ToolRegistry';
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

// ── edit_file ──────────────────────────────────────────────────────────────────
//
// One edit per call, in the argument names every agent tool set uses
// (`docs/plans/STANDARD_TOOL_SHAPES_PLAN.md`, rule 1 and note F). The batch
// form (`edits[]`) is gone: several edits are several calls, and file
// mutations already execute in call order (`sidebar/ToolDispatchParallel.ts`),
// so a dependent edit sees what its predecessor wrote. An old-shape call is
// refused before anything else runs (`argumentAliases.ts`
// `retiredShapeRefusal`), so nothing here reads `path`, `old_str`, `new_str`
// or `edits`.

/**
 * `replace_all` as the call sent it.
 *
 * `ToolRegistry.invalidArgs` coerces a quoted `"true"` for a declared boolean,
 * but callers that dispatch without that pre-check (`benchmark/toolHost.ts`,
 * `contactWebTools.ts`) hand the handler whatever arrived, and a string read as
 * false would have replaced one copy and reported success.
 */
function replaceAllValue(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') {
    throw new Error(`edit_file: replace_all must be true or false, not ${JSON.stringify(value)}.`);
  }
  return value;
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
          'Replace the FIRST occurrence of old_string with new_string in a file. old_string ' +
          'must match exactly, including whitespace (a block that differs only by one uniform ' +
          'indentation shift is found and new_string is shifted to match, and the result says ' +
          'so). replace_all: true replaces EVERY occurrence and names the count; otherwise the ' +
          'result names the copies left in the file. Several edits to one file are several ' +
          'calls, sent in order. Lines print as `N|text`; copy only the text after the first ' +
          '`|`.',
        parameters: {
          type: 'object',
          properties: {
            file_path: {
              type: 'string',
              description: 'File path (absolute or workspace-relative).',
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
                'Replace every occurrence of old_string, not only the first (default false). ' +
                'The result says how many it replaced.',
            },
          },
          required: ['file_path', 'old_string', 'new_string'],
          additionalProperties: false,
        },
      },
    },
    permission: 'write',
    mutation: { paths: (args) => [args['file_path'] as string], showDiff: true },
    handler: async (args, context) => {
      const workspaceRoot = defaultWorkspaceRoot();
      const requestedPath = args['file_path'] as string;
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

      let content: string;
      let fileState: ExpectedFileState;
      try {
        fileState = (() => {
          const stat = fs.statSync(filepath);
          return { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
        })();
        content = fs.readFileSync(filepath, 'utf8');
        const afterRead = fs.statSync(filepath);
        if (
          afterRead.size !== fileState.size ||
          afterRead.mtimeMs !== fileState.mtimeMs ||
          afterRead.ctimeMs !== fileState.ctimeMs
        ) {
          throw new Error('file changed while it was being read; re-read and retry');
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error(
            `edit_file: no file at ${filepath} (the path "${requestedPath}" resolved against the workspace root ${workspaceRoot}). edit_file changes an existing file only: to create it, use write_file; to look for it, use find_files.`,
          );
        }
        throw new Error(`edit_file: cannot read file — ${(err as Error).message}`);
      }

      // One scan answers both "where is it" and "how many copies are there", so
      // the replace_all decision and the warning about the copies this call did
      // not replace come from the same look. Inserted text takes the file's own
      // line ending, so an edit never leaves a CRLF file with stray LF lines.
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
      // Default false keeps what this tool has always done: the first
      // occurrence, and the result saying so. `replace_all` takes every
      // non-overlapping copy in ascending order.
      const chosen = replaceAll ? found : found.slice(0, 1);
      const inserted = applyEol(shiftedMatch ? shiftedMatch.newStr : newStr, eol);
      // One pass builds the result and every seam's line number. Each match
      // used to splice a copy of the whole file, and each seam counted its
      // line from the start of the file again, so a replace_all over 20,000
      // copies cost 20,000 scans of the file instead of one. The join check
      // still reads the finished text: jelly-press joined two statements by
      // dropping a line break and found it 45 minutes later (2026-10-09),
      // and a replace_all that did it to three copies had to name all three.
      const before = content;
      const seams: ReplaceSeam[] = [];
      const pieces: string[] = [];
      let cursor = 0;
      let built = 0; // length of the text emitted so far, in the finished string
      let newlines = 0; // '\n' in that same prefix
      for (const [seen, match] of chosen.entries()) {
        if (seen !== 0 && seen % ABORT_CHECK_MATCHES === 0 && context?.abortSignal?.aborted) {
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
      const updated = pieces.join('');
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
      /**
       * What `replace_all` did, and what it did not.
       *
       * The count is cheap. The warning is the point: a file that still holds
       * two copies of the text the model just replaced reads as a completed
       * edit, and the next round builds its anchor from a file that no longer
       * matches what the model thinks it wrote. Counted from the finished text,
       * not from the copies left unpaired: `new_string` can contain
       * `old_string`, and those copies were invisible to the old count.
       */
      const copiesNote =
        chosen.length < found.length
          ? (() => {
              const stillInFile = findAllEditMatches(updated, oldStr).length;
              const insideNew = stillInFile - (found.length - chosen.length);
              const plural = stillInFile !== 1;
              const inside = insideNew ? `, ${insideNew} inside the new text` : '';
              return (
                `\n${stillInFile} more ${plural ? 'copies' : 'copy'} of old_string ` +
                `${plural ? 'are' : 'is'} still in the file (only the first of ` +
                `${found.length} was replaced${inside}). Use replace_all: true to replace every one.`
              );
            })()
          : '';
      const joined =
        joins.length > 0
          ? `\nWarning: the replacement removed a line break, so two lines are now one (${joins.join('; ')}). ` +
            'If that was not intended, re-read that line and put the line break back.'
          : '';
      const text =
        chosen.length > 1
          ? `Replaced ${chosen.length} occurrences in ${requestedPath}${adjusted}${copiesNote}${joined}`
          : `Replaced in ${requestedPath}${adjusted}${copiesNote}${joined}`;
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
    },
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

/**
 * The 1-based line where an edit merged two lines, or undefined. That happens
 * when the replaced text began or ended with a line break that the replacement
 * dropped, and text sits on both sides of the seam: jelly-press joined two
 * statements this way and found it 45 minutes later (2026-10-09). Deleting
 * whole lines is not a join — the seam then still ends at a line break.
 */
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
