/** Owns the marked agent-note template and the only marker pairing any reader of a file may trust. */

import agentNoteText from './agentNote.md';

/** The section's boundaries. A user removes the note by deleting everything
 *  between these two comment lines; nothing outside them is ever touched. */
export const AGENT_NOTE_START = '<!-- forge-agent-mesh:start -->';
export const AGENT_NOTE_END = '<!-- forge-agent-mesh:end -->';

/**
 * Static so the fixture can pin the text. One text for every file: the same
 * few lines go into a workspace's `AGENTS.md` and into the owner's own
 * `~/.claude/CLAUDE.md`, because what they name — three skills — is the same
 * wherever the note is read.
 */
export const AGENT_NOTE_TEMPLATE = agentNoteText;

/** The note as it should appear in a file: markers, body, markers. */
export function buildAgentMeshNote(): string {
  return `${AGENT_NOTE_START}\n${AGENT_NOTE_TEMPLATE.trimEnd()}\n${AGENT_NOTE_END}`;
}

interface Span {
  start: number;
  end: number;
}

/** Why a file's markers cannot be trusted: a start whose section never closes,
 *  or an end marker standing outside any section. Either way the bytes between
 *  the markers are not Forge's to decide about, so the file is left alone. It
 *  reaches the caller only inside `AgentMeshNoteApplyResult` or the
 *  `locateAgentMeshSections` answer, so it is not exported. */
type AgentMeshMarkerProblem = 'start marker with no end marker' | 'end marker with no start marker';

/** Every index of `marker`, ascending. */
function allIndicesOf(content: string, marker: string): number[] {
  const found: number[] = [];
  for (let from = 0; ; ) {
    const at = content.indexOf(marker, from);
    if (at < 0) return found;
    found.push(at);
    from = at + marker.length;
  }
}

/**
 * The file's complete marked sections, or the first reason its markers cannot
 * be paired.
 *
 * Pairing is positional: the nth start goes with the nth end. A start with no
 * end after it is a section the owner half-deleted, and guessing that it runs
 * to the end of the file is what once deleted the user's own lines below it.
 * The same accident in another shape is a start sitting inside the section the
 * previous start opened: positional pairing then makes two overlapping spans,
 * and replacing the first one would delete the user's lines between the two
 * starts, so a start before the previous section's end is refused as the
 * missing end it is. An end marker left over once every start is paired is a
 * marker the owner typed, or one Forge's own writer never put there, and either
 * way nothing may be removed between it and the nearest start.
 *
 * This is the one pairing every reader shares: `applyAgentMeshNote` refuses on
 * it, `removeAgentMeshSections` refuses on it, and a refresh reports it instead
 * of rewriting the file.
 */
function locateAgentMeshSections(
  content: string,
): { spans: Span[] } | { problem: AgentMeshMarkerProblem } {
  const starts = allIndicesOf(content, AGENT_NOTE_START);
  const ends = allIndicesOf(content, AGENT_NOTE_END);
  const spans: Span[] = [];
  for (const [index, start] of starts.entries()) {
    const end = ends[index];
    if (end === undefined || end < start) return { problem: 'start marker with no end marker' };
    // Overlapping spans mean the earlier section's own end marker is the one
    // missing, so neither span can be trusted and nothing here may be written.
    const previous = spans[spans.length - 1];
    if (previous !== undefined && start < previous.end) {
      return { problem: 'start marker with no end marker' };
    }
    spans.push({ start, end: end + AGENT_NOTE_END.length });
  }
  if (ends.length > starts.length) return { problem: 'end marker with no start marker' };
  return { spans };
}

/** How many complete sections a document holds — the guard against a duplicated
 *  note. A file whose markers cannot be paired holds no complete one. */
export function countAgentMeshSections(content: string): number {
  const located = locateAgentMeshSections(content);
  return 'spans' in located ? located.spans.length : 0;
}

/** What a write did. `torn` means the file's markers cannot be trusted, so the
 *  content handed back is the content that was there, byte for byte, and
 *  `reason` is the pairing problem that says why nothing was changed. */
type AgentMeshNoteApplyStatus = 'created' | 'appended' | 'replaced' | 'unchanged' | 'torn';

export type AgentMeshNoteApplyResult =
  | { status: Exclude<AgentMeshNoteApplyStatus, 'torn'>; content: string }
  | { status: 'torn'; content: string; reason: AgentMeshMarkerProblem };

/** `text` without the line breaks at its end, and whether any were there. */
function trimTrailingLineBreaks(text: string, eol: string): { text: string; removed: boolean } {
  let end = text.length;
  while (end >= eol.length && text.startsWith(eol, end - eol.length)) end -= eol.length;
  return { text: text.slice(0, end), removed: end !== text.length };
}

/** Is the text at `from` already starting a line of its own? Then a dropped
 *  section's own line break may go with it: the kept text after it is still
 *  separated from whatever comes before. */
function startsOnItsOwnLine(content: string, from: number): boolean {
  return content.startsWith('\n', from) || content.startsWith('\r', from);
}

/** Insert or replace one marked note while preserving line endings and outside content.
 * Replace the first section and remove duplicates; user text outside markers is untouched,
 * and every user line stays on its own line.
 * Refuse a file whose markers are torn rather than guess where its section ends.
 */
export function applyAgentMeshNote(
  existing: string | undefined,
  note: string,
): AgentMeshNoteApplyResult {
  if (existing === undefined) return { status: 'created', content: `${note}\n` };

  const located = locateAgentMeshSections(existing);
  if ('problem' in located) return { status: 'torn', content: existing, reason: located.problem };

  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const noteInFileEnding = note.split('\n').join(eol);

  if (located.spans.length === 0) {
    const separator = existing.endsWith(eol) ? eol : `${eol}${eol}`;
    return {
      status: 'appended',
      content: `${existing}${separator}${noteInFileEnding}${eol}`,
    };
  }

  const rebuilt: string[] = [];
  let cursor = 0;
  for (const [index, span] of located.spans.entries()) {
    const between = existing.slice(cursor, span.start);
    if (index === 0) {
      rebuilt.push(between, noteInFileEnding);
    } else {
      // A later section is dropped, together with the line breaks that
      // separated it from the previous one, so the file does not grow gaps.
      // Only line breaks go: text the owner wrote between two sections stays,
      // and the break that ends its last kept line stays, so no user line is
      // ever joined onto a marker.
      const trimmed = trimTrailingLineBreaks(between, eol);
      rebuilt.push(trimmed.text);
      if (trimmed.removed && !startsOnItsOwnLine(existing, span.end)) rebuilt.push(eol);
    }
    cursor = span.end;
  }
  rebuilt.push(existing.slice(cursor));
  const content = rebuilt.join('');
  return {
    status: content === existing ? 'unchanged' : 'replaced',
    content,
  };
}

/** What taking the note out did. `none` means the file never had a marker; `lone-marker`
 *  means it holds one Forge cannot trust, so nothing was touched. */
export type AgentMeshNoteRemoveStatus = 'removed' | 'none' | 'lone-marker';

/** Drop the blank line `applyAgentMeshNote` inserted before an appended section:
 *  exactly one EOL, and only when the text really ends with two of them. */
function dropSeparatorBlankLine(text: string): string {
  if (!/(?:\r?\n){2}$/u.test(text)) return text;
  return text.endsWith('\r\n') ? text.slice(0, -2) : text.slice(0, -1);
}

/** Remove marked sections while preserving outside bytes and original line endings.
 * Refuse malformed marker pairs and leave content untouched rather than risk deleting user text.
 * Remove only the EOL and separator added by `applyAgentMeshNote`.
 */
export function removeAgentMeshSections(content: string): {
  status: AgentMeshNoteRemoveStatus;
  content: string;
} {
  const located = locateAgentMeshSections(content);
  if ('problem' in located) return { status: 'lone-marker', content };
  if (located.spans.length === 0) return { status: 'none', content };

  let kept = '';
  let cursor = 0;
  for (const span of located.spans) {
    let stop = span.end;
    if (content.startsWith('\r\n', stop)) stop += 2;
    else if (content.startsWith('\n', stop)) stop += 1;
    kept = dropSeparatorBlankLine(kept + content.slice(cursor, span.start));
    cursor = stop;
  }
  return { status: 'removed', content: kept + content.slice(cursor) };
}

/** The two file names agent CLIs read, in the order the note should consider them. */
export const AGENT_INSTRUCTION_FILE_NAMES = ['AGENTS.md', 'CLAUDE.md'] as const;

/**
 * The one line that makes a `CLAUDE.md` import the workspace's `AGENTS.md`:
 * Claude Code expands an `@file` line into the context it is given, so the
 * section Forge writes into `AGENTS.md` reaches a Claude Code session through
 * it. Forge recognises only the line on its own — Claude Code also accepts a
 * path with a directory or a glob, and `@AGENTS.md` alone is the whole of what
 * Forge writes, so that is the whole of what Forge reads back.
 */
const AGENTS_MD_IMPORT_LINE = '@AGENTS.md';

/** Does this content already import `AGENTS.md` on a line of its own? A mention
 *  inside a sentence does not count: only a line Claude Code would act on. */
export function hasAgentsMdImportLine(content: string): boolean {
  return content.split(/\r?\n/u).some((line) => line.trim() === AGENTS_MD_IMPORT_LINE);
}

/** The whole content of a `CLAUDE.md` Forge creates: the import line, one
 *  newline, nothing else, no markers. Writing the section into that file as
 *  well would put the same text into Claude Code's context twice. */
export const AGENTS_MD_IMPORT_FILE_CONTENT = `${AGENTS_MD_IMPORT_LINE}\n`;

/** One file in the install plan: which file, and what is written into it. */
export interface AgentNoteTarget {
  name: (typeof AGENT_INSTRUCTION_FILE_NAMES)[number];
  /** `section`: the marked note. `import`: a created `CLAUDE.md` holding only
   *  the `@AGENTS.md` line, which is how a file Forge creates reaches Claude. */
  write: 'section' | 'import';
}

/** Put the note in `AGENTS.md` and in an existing `CLAUDE.md` unless it imports AGENTS.md.
 * Create missing `CLAUDE.md` as only `@AGENTS.md` to avoid duplicate note text.
 */
export function agentNoteTargetFiles(
  existingNames: readonly string[],
  claudeHasImportLine: boolean,
): AgentNoteTarget[] {
  const plan: AgentNoteTarget[] = [{ name: 'AGENTS.md', write: 'section' }];
  if (!existingNames.includes('CLAUDE.md')) {
    plan.push({ name: 'CLAUDE.md', write: 'import' });
  } else if (!claudeHasImportLine) {
    plan.push({ name: 'CLAUDE.md', write: 'section' });
  }
  return plan;
}
