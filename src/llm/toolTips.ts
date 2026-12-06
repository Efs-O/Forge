/** Moves Forge-tool tips from the shared table into the matching tool
 * description, where the model sees them while building that call. Keep rows
 * authored in the tips files and this module type-only to avoid prompt cycles.
 */

import type { ToolDefinition } from './types';

/** Rows appended to one tool's description, in file order; the rest stay in the table. */
export const TOOL_TIPS_MAX_PER_TOOL = 20;
/** Bytes of rows appended to one tool's description; the rest stay in the table. */
export const TOOL_TIPS_MAX_BYTES_PER_TOOL = 5000;

/** The section heading both tips files use for Forge-tool rows. */
const SECTION_HEADING = /^##[ \t]+FORGE_TOOLS[ \t]*\r?$/;
/** A numbered tips row, as the tips files write them. */
const NUMBERED_ROW = /^\s*\d+\.\s/;
/** The `1. ` prefix off a row; what is left is the row's body. */
const NUMBER_PREFIX = /^\s*\d+\.\s+/;
/** The `` `tool_name` · tip `` body a row must have to move into a tool. */
const NAMED_ROW = /^`([^`]+)`[ \t]*\u00B7[ \t]*(\S.*)$/;

export interface SplitToolTips {
  /** `text` with every `## FORGE_TOOLS` section removed, plus any overflow rows at the end. */
  table: string;
  /** Bullets to append, keyed by registered tool name, in file order. */
  byTool: Map<string, string[]>;
}

interface ToolTipsState {
  byTool: Map<string, string[]>;
  keptBytes: Map<string, number>;
  overflowCounts: Map<string, number>;
  overflowRows: string[];
}

function collectToolTipSection(
  lines: string[],
  startRow: number,
  endRow: number,
  state: ToolTipsState,
): void {
  for (let row = startRow; row < endRow; row++) {
    const body = (lines[row] ?? '').replace(NUMBER_PREFIX, '').trim();
    if (!body) continue;
    const named = NAMED_ROW.exec(body);
    if (!named) {
      state.overflowRows.push(body);
      continue;
    }
    const name = named[1] ?? '';
    const bullet = named[2] ?? '';
    const kept = state.byTool.get(name) ?? [];
    const bytes = Buffer.byteLength(bullet, 'utf8');
    const candidateBytes = kept.length === 0 ? bytes : (state.keptBytes.get(name) ?? 0) + 1 + bytes;
    if (kept.length >= TOOL_TIPS_MAX_PER_TOOL || candidateBytes > TOOL_TIPS_MAX_BYTES_PER_TOOL) {
      state.overflowRows.push(`\`${name}\` \u00B7 ${bullet}`);
      state.overflowCounts.set(name, (state.overflowCounts.get(name) ?? 0) + 1);
      continue;
    }
    state.byTool.set(name, [...kept, bullet]);
    state.keptBytes.set(name, candidateBytes);
  }
}

/** Extract numbered tool rows, merge duplicate sections in file order, and return overflow rows to the table. */
export function splitToolTips(text: string): SplitToolTips {
  const lines = text.split('\n');
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  const lineAt = (n: number): string => lines[n] ?? '';

  const state: ToolTipsState = {
    byTool: new Map<string, string[]>(),
    keptBytes: new Map<string, number>(),
    overflowCounts: new Map<string, number>(),
    overflowRows: [],
  };
  const removals: Array<[number, number]> = [];

  let i = 0;
  while (i < lines.length) {
    if (!SECTION_HEADING.test(lineAt(i))) {
      i++;
      continue;
    }
    let end = i + 1;
    while (end < lines.length && (lineAt(end).trim() === '' || NUMBERED_ROW.test(lineAt(end)))) {
      end++;
    }
    let from = i;
    // Only a section that runs to the end of the text can leave a blank run
    // behind, so only then do its preceding blank lines go with it. When the
    // section stops at a following line, that blank run belongs to the text.
    if (end === lines.length) {
      while (from > 0 && lineAt(from - 1).trim() === '') from--;
    }
    removals.push([starts[from] ?? 0, starts[end] ?? text.length]);
    collectToolTipSection(lines, i + 1, end, state);
    i = end;
  }

  for (const [name, count] of state.overflowCounts) {
    state.byTool.set(name, [
      ...(state.byTool.get(name) ?? []),
      `(${count} more in the tips table)`,
    ]);
  }

  let table = text;
  for (let r = removals.length - 1; r >= 0; r--) {
    const [from, to] = removals[r] ?? [0, 0];
    table = table.slice(0, from) + table.slice(to);
  }
  const { byTool, overflowRows } = state;
  if (overflowRows.length > 0) {
    const rows = overflowRows.map((row, n) => `${n + 1}. ${row}`).join('\n');
    const kept = table.replace(/\s+$/, '');
    table = kept === '' ? `## FORGE_TOOLS\n${rows}\n` : `${kept}\n\n## FORGE_TOOLS\n${rows}\n`;
  }
  return { table, byTool };
}

/**
 * Return a new definition list with each tool's tips appended to its description.
 *
 * Never mutates: the registry's definitions are shared between rounds and
 * models, and a description that grew in place would grow again on every round.
 * A tool with no rows comes back as the SAME object, so a request with no tool
 * tips is byte-identical to one before this feature existed.
 */
export function withToolTips(
  defs: ToolDefinition[],
  byTool: ReadonlyMap<string, readonly string[]>,
): ToolDefinition[] {
  return defs.map((def) => {
    const bullets = byTool.get(def.function.name);
    if (!bullets || bullets.length === 0) return def;
    const known = bullets.map((bullet) => `- ${bullet}`).join('\n');
    return {
      ...def,
      function: {
        ...def.function,
        description: `${def.function.description}\n\nKnown mistakes:\n${known}`,
      },
    };
  });
}
