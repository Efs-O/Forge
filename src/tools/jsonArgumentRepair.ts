/**
 * The bounded repair for an array or object argument that arrived as hand-written
 * JSON text instead of the parsed value.
 *
 * **Who writes the arguments.** The model does not write JSON for a tool call.
 * Strata's chat template (`N:/Strata/serve/chat_template.jinja:83`) has it write
 * `<function=NAME>` / `<parameter=NAME>value</parameter>` blocks, and the engine
 * builds the JSON itself (`N:/Strata/serve/frontend.py:1503` emits the parameter
 * name as `json.dumps(pname) + ":"` — no space after the colon, which is what
 * every failing call's `raw_arguments` shows; `:1541` escapes a declared string
 * value with `json.dumps`; `:1552-1554` sends every other type through
 * `coerce_value` first). So a top-level string argument arrives exactly as the
 * model wrote it, escapes and all, and never needs a repair.
 *
 * An array or object argument is the one place the model must hand-write JSON:
 * its text goes through `coerce_value` (`frontend.py:1097`), which tries
 * `json.loads(..., strict=False)` and then `lenient_json`, and when both fail
 * returns the text unchanged — so Forge receives a string where the schema says
 * array. Measured across the whole session archive (rows deduped): 8,171
 * `edit_file` calls sent a real array and 36 sent a broken one;
 * `apply_line_edits`: 362 real, 21 broken. Not one of the 60 strings was valid
 * JSON, so every one of them is a genuine slip, not a quoting accident.
 *
 * **What the slips are** (counted inside the strings of those 60): an
 * unescaped double quote from the code the model is quoting (the largest class,
 * 19+), a wrong nesting brace (5), a value left unquoted (3), and three escape
 * slips that have exactly one reading each — any backslash that does not start
 * a valid JSON escape (the model meant a literal backslash: `\'`, `\d`, `\`
 * before a real line break, 21 cases), and a raw control character inside a
 * string (216 across the 60). This module repairs only those, because they are
 * the only ones whose meaning is certain: a backslash JSON cannot read was
 * typed by the model as source text, so it stays a backslash; a raw control
 * character is the same character either way. The structural slips keep the
 * existing refusal, which names the character position — a tolerant reader that
 * guesses where a string ends would fix them too, but it can silently mis-parse
 * a long list of edits and write wrong code, and a refusal cannot. One structural
 * shape is read after all, because nothing is guessed there: the value before the
 * tail is complete, valid JSON, and the tail is the end of the whole tool call the
 * model was still writing (`]}` or `], "path": "x"}`) — see `readCallTail`.
 *
 * Nothing here runs unless the value is a string that starts like the shape the
 * schema declares, and it changes nothing unless the repaired text parses. The
 * one exception is the escape restore (`restoreStringArrayItemEscapes`): Strata's
 * `coerce_value` (`frontend.py:1112`) decodes JSON text engine-side, so a declared
 * string array can arrive as a real array whose items hold a TAB where `\t` was
 * typed. It runs on real arrays and on repaired ones alike, gives the five control
 * characters their escapes back, and reports through the same note.
 */

import { isJsonObject, parseJson } from '../util/jsonInput';

/** A repaired argument's value, plus what was changed, for the refusal-free path. */
export interface RepairedJsonArgument {
  value: unknown;
  /** What was repaired, in short phrases; capped, and empty when the text parsed as it stood. */
  repairs: string[];
  /** Total repair count, including those beyond the reporting cap. */
  total: number;
}

/** The most repair positions one call may report. */
const MAX_REPORTED_REPAIRS = 5;

/** The JSON escapes for the control characters a model writes for real. */
const CONTROL_ESCAPES = new Map([
  ['\b', '\\b'],
  ['\f', '\\f'],
  ['\n', '\\n'],
  ['\r', '\\r'],
  ['\t', '\\t'],
]);

/**
 * Read `text` as the JSON value it was meant to be: parse it first, and only if
 * that fails apply the bounded repair and parse again. Returns undefined when
 * neither works, so the caller's existing refusal still runs. `strict` JSON is
 * used for the second read as well — a value Forge accepts must be a value the
 * handler can trust, not one a lenient reader stretched.
 */
export function parseJsonArgumentText(text: string): RepairedJsonArgument | undefined {
  const direct = tryParse(text);
  if (direct !== undefined) return { value: direct, repairs: [], total: 0 };
  const repaired = repairJsonStringEscapes(text);
  if (repaired === undefined) return undefined;
  const value = tryParse(repaired.text);
  if (value === undefined) return undefined;
  return { value, repairs: repaired.repairs, total: repaired.total };
}

function tryParse(text: string): unknown | undefined {
  const parsed = parseJson(text);
  return parsed.ok ? parsed.value : undefined;
}

interface RepairResult {
  text: string;
  repairs: string[];
  total: number;
}

/** The walk's output, plus whether it escaped a raw control character. */
interface StringEscapeWalk extends RepairResult {
  sawRawControl: boolean;
}

/**
 * Rewrite the inside of JSON strings only; everything outside a string is
 * copied through, so the structure the caller checks is never touched. The
 * reading depends on what the text itself carries:
 *
 * - **A text with raw control characters inside its strings** is real
 *   multi-line source, and today's reading stands: a backslash not followed by
 *   one of `" \ / b f n r t u` becomes `\\` (a literal backslash) and the next
 *   character is processed normally — a real line break after it is then
 *   escaped by the control-character rule, a single quote passes through, a
 *   regex escape like `\d` keeps its backslash. A raw control character inside
 *   a string becomes its escape: the decoded text is the same character either
 *   way, and this is what lets the strict re-read pass. Valid JSON escapes are
 *   passed through unchanged, so the model's correct `\n` in multi-line edit
 *   text still decodes.
 * - **A text without them** fails strict parsing on its backslashes alone, and
 *   once one backslash is proven not to start a JSON escape the whole string is
 *   source text: every backslash stays literal, including `\b \f \n \r \t`,
 *   which stop decoding into control characters. `\"`, `\\`, `\/` and `\uXXXX`
 *   keep their JSON reading — they are never ambiguous, and `\"` is what keeps
 *   a quoted phrase inside the string. This is the Windows-path case (R6,
 *   2026-12-19): `["\.forge\tmp\mt\r5-d1.png"]` was typed with separators, and
 *   the item must arrive exactly as typed, not with a TAB and a CR inside it.
 */
function repairJsonStringEscapes(text: string): RepairResult | undefined {
  const asWritten = walkJsonStringEscapes(text, false);
  if (asWritten.total === 0) return undefined;
  if (asWritten.sawRawControl) {
    return { text: asWritten.text, repairs: asWritten.repairs, total: asWritten.total };
  }
  const literal = walkJsonStringEscapes(text, true);
  if (literal.total === 0) return undefined;
  return { text: literal.text, repairs: literal.repairs, total: literal.total };
}

/**
 * One pass of the rewrite. `literal` takes the control-character escapes out of
 * the readable set, so `\n`, `\t` … are doubled like the invalid ones instead
 * of decoding; everything else is identical in both modes.
 */
function walkJsonStringEscapes(text: string, literal: boolean): StringEscapeWalk {
  const out: string[] = [];
  const repairs: string[] = [];
  let total = 0;
  let inString = false;
  let sawRawControl = false;
  let at = 0;
  const readable = literal ? '"\\/u' : '"\\/bfnrtu';
  const note = (message: string, offset: number): void => {
    total += 1;
    if (repairs.length >= MAX_REPORTED_REPAIRS) return;
    repairs.push(`${message} at character ${offset + 1}`);
  };
  while (at < text.length) {
    const char = text[at];
    if (!inString) {
      if (char === '"') inString = true;
      out.push(char);
      at += 1;
      continue;
    }
    if (char === '\\') {
      const next = at + 1 < text.length ? text[at + 1] : '';
      if (next !== '' && readable.includes(next)) {
        out.push('\\', next);
        at += 2;
        continue;
      }
      // Any other character (including a real line break, a single quote, or
      // end-of-text): the model meant a literal backslash. Double it so JSON
      // sees one; the next character is then processed normally.
      out.push('\\', '\\');
      note(
        literal && next !== '' && 'bfnrt'.includes(next)
          ? 'a control-character escape was kept as a literal backslash'
          : 'a backslash with no valid escape was kept as a literal backslash',
        at,
      );
      at += 1;
      continue;
    }
    if (char === '"') {
      inString = false;
      out.push(char);
      at += 1;
      continue;
    }
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20) {
      sawRawControl = true;
      const named = CONTROL_ESCAPES.get(char);
      out.push(named ?? `\\u${code.toString(16).padStart(4, '0')}`);
      note('a raw control character inside a string was escaped', at);
      at += 1;
      continue;
    }
    out.push(char);
    at += 1;
  }
  return { text: out.join(''), repairs, total, sawRawControl };
}

/**
 * The end of the tool call, written inside the value: the model finished the
 * array and went on writing the call around it. Measured 9 times in the session
 * archive — `apply_line_edits` `operations` with `], "path": "…"}` after the
 * array (2c3d8f4c ×2, 571eaf46, and `path` was absent from the call, so the
 * model had nowhere else to put it), and `ask_user` `questions` with one extra
 * `}` — the call object's own brace (6 calls). Only these two tails are read:
 * the head must parse as JSON on its own, every key the tail carries must be a
 * declared parameter the call lacks, and any other tail is refused as before.
 */
const CALL_TAIL_REPAIR =
  "the end of the tool call, written inside this value, was read as the call's own arguments";

/**
 * Index of the bracket that closes the JSON value starting at `from`, or -1 when
 * the brackets never close. Strings are skipped (a `"` toggles, a `\` inside a
 * string skips the next character), so a bracket inside a string is not a bracket.
 */
function firstJsonValueEnd(text: string, from: number): number {
  let depth = 0;
  for (let at = from; at < text.length; at++) {
    const char = text[at];
    if (char === '"') {
      at += 1;
      while (at < text.length) {
        if (text[at] === '\\') {
          at += 2;
          continue;
        }
        if (text[at] === '"') break;
        at += 1;
      }
      continue;
    }
    if (char === '[' || char === '{') {
      depth += 1;
      continue;
    }
    if (char === ']' || char === '}') {
      depth -= 1;
      if (depth === 0) return at;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

/**
 * Read `value` as the declared argument plus the end of the call that followed
 * it. Returns undefined for every other tail, so the caller leaves the argument
 * alone and the existing refusal names the position.
 */
function readCallTail(
  value: string,
  key: string,
  declared: object,
  present: Record<string, unknown>,
): { parsed: RepairedJsonArgument; extra: Record<string, unknown> } | undefined {
  const end = firstJsonValueEnd(value, value.length - value.trimStart().length);
  if (end < 0) return undefined;
  const head = value.slice(0, end + 1);
  const parsed = parseJsonArgumentText(head);
  if (parsed === undefined) return undefined;
  const rest = value.slice(end + 1).trim();
  if (rest === '}') return { parsed, extra: {} };
  if (!rest.startsWith(',') || !rest.endsWith('}')) return undefined;
  const tail = parseJson('{' + rest.slice(1));
  if (!tail.ok || !isJsonObject(tail.value)) return undefined;
  const extra: Record<string, unknown> = {};
  for (const [extraKey, extraValue] of Object.entries(tail.value)) {
    const usable =
      extraKey !== key &&
      Object.hasOwn(declared, extraKey) &&
      present[extraKey] === undefined &&
      extraValue !== undefined;
    if (!usable) return undefined;
    extra[extraKey] = extraValue;
  }
  return { parsed, extra };
}

/**
 * Repair every declared array or object argument that arrived as text, in place
 * on the live `args` object, so the handler receives the real value. Only keys
 * the tool declares with `type: 'array'` or `'object'` are touched, and only
 * when the string starts with the bracket that shape opens — a plain string
 * value is never a candidate. Returns the keys it replaced, the repair phrases,
 * and the total repair count.
 */
export interface JsonArgumentRepairReport {
  replacedKeys: string[];
  repairs: string[];
  total: number;
  /** Declared string-array arguments whose items were given back their JSON escapes. */
  restored?: RestoredStringArray[];
}

export function repairDeclaredJsonArguments(
  properties: unknown,
  present: Record<string, unknown>,
): JsonArgumentRepairReport {
  if (typeof properties !== 'object' || properties === null)
    return { replacedKeys: [], repairs: [], total: 0 };
  const replacedKeys: string[] = [];
  const allRepairs: string[] = [];
  let total = 0;
  for (const [key, schema] of Object.entries(properties)) {
    const expected =
      typeof schema === 'object' && schema !== null && 'type' in schema ? schema.type : undefined;
    if (expected !== 'array' && expected !== 'object') continue;
    const value = present[key];
    if (typeof value !== 'string') continue;
    const opens = expected === 'array' ? '[' : '{';
    if (!value.trimStart().startsWith(opens)) continue;
    let repaired = parseJsonArgumentText(value);
    let callTail: Record<string, unknown> | undefined;
    if (repaired === undefined) {
      // The text did not parse as it stands. Before giving up, look for the end
      // of the call written after a complete value.
      const tail = readCallTail(value, key, properties, present);
      if (tail === undefined) continue;
      repaired = tail.parsed;
      callTail = tail.extra;
    }
    present[key] = repaired.value;
    replacedKeys.push(key);
    allRepairs.push(...repaired.repairs);
    total += repaired.total;
    if (callTail !== undefined) {
      for (const [extraKey, extraValue] of Object.entries(callTail)) {
        present[extraKey] = extraValue;
        replacedKeys.push(extraKey);
      }
      allRepairs.push(CALL_TAIL_REPAIR);
      total += 1;
    }
  }
  return { replacedKeys, repairs: allRepairs, total };
}

/** The most restored entry numbers one argument names in its note. */
const MAX_REPORTED_ENTRIES = 3;

/**
 * One declared string-array argument whose items were given back their JSON
 * escapes: the argument's name, the 1-based entry numbers restored (capped for
 * reporting), how many were restored beyond that cap, and the distinct escapes
 * restored in it.
 */
export interface RestoredStringArray {
  key: string;
  entries: number[];
  moreEntries: number;
  escapes: string[];
}

/** The shape the escape restore judges: `type: 'array'` with `items: { type: 'string' }`. */
function isStringArraySchema(schema: unknown): boolean {
  if (typeof schema !== 'object' || schema === null) return false;
  if ((schema as { type?: unknown }).type !== 'array') return false;
  const items = (schema as { items?: unknown }).items;
  if (typeof items !== 'object' || items === null || Array.isArray(items)) return false;
  return (items as { type?: unknown }).type === 'string';
}

/** Whether every control character below 0x20 in the item is one of the five escapes. */
function itemIsRestorable(item: string): boolean {
  for (const char of item) {
    if ((char.codePointAt(0) ?? 0) < 0x20 && !CONTROL_ESCAPES.has(char)) return false;
  }
  return true;
}

/** The item with each control character replaced by its escape; undefined when there are none. */
function escapeControlCharacters(item: string): { text: string; escapes: string[] } | undefined {
  const out: string[] = [];
  const escapes: string[] = [];
  let changed = false;
  for (const char of item) {
    const named = CONTROL_ESCAPES.get(char);
    if (named === undefined) {
      out.push(char);
      continue;
    }
    out.push(named);
    if (!escapes.includes(named)) escapes.push(named);
    changed = true;
  }
  return changed ? { text: out.join(''), escapes } : undefined;
}

/**
 * Give the JSON escapes back to the items of a declared string array, in place.
 *
 * Strata's `coerce_value` (`frontend.py:1112`, outside this repo) decodes JSON
 * text engine-side, so `["C:\\new\\test.png"]` reaches Forge as a real array
 * holding `C:<LF>ew<TAB>est.png` — the string repair never sees it. Each of the
 * five control characters can only have come from backslash plus that letter in
 * these arrays: every declared string array in src is a path or key list
 * (`generate_image` `reference_paths`, `stage` and `restore_file` `paths`,
 * `desktop_press` `keys`), so the mapping back is exact. It runs on a real array
 * and on one the text repair just produced alike; an item holding any other
 * control character below 0x20 is left whole, so the tool's own refusal or
 * handling still judges it. Object items, object arguments and plain strings are
 * never candidates.
 */
export function restoreStringArrayItemEscapes(
  properties: unknown,
  present: Record<string, unknown>,
): RestoredStringArray[] {
  if (typeof properties !== 'object' || properties === null) return [];
  const restored: RestoredStringArray[] = [];
  for (const [key, schema] of Object.entries(properties)) {
    if (!isStringArraySchema(schema)) continue;
    const value = present[key];
    if (!Array.isArray(value)) continue;
    const entries: number[] = [];
    let moreEntries = 0;
    const escapes: string[] = [];
    for (let at = 0; at < value.length; at++) {
      const item = value[at];
      if (typeof item !== 'string') continue;
      if (!itemIsRestorable(item)) continue;
      const escaped = escapeControlCharacters(item);
      if (escaped === undefined) continue;
      value[at] = escaped.text;
      for (const escape of escaped.escapes) {
        if (!escapes.includes(escape)) escapes.push(escape);
      }
      if (entries.length < MAX_REPORTED_ENTRIES) entries.push(at + 1);
      else moreEntries += 1;
    }
    if (entries.length > 0 || moreEntries > 0) {
      restored.push({ key, entries, moreEntries, escapes });
    }
  }
  return restored;
}

/**
 * The note the model reads when a repair replaced a value or an escape restore
 * ran: one sentence each, joined. Returns undefined when nothing happened.
 */
export function jsonArgumentRepairNote(report: JsonArgumentRepairReport): string | undefined {
  const sentences: string[] = [];
  if (report.replacedKeys.length > 0) {
    const keys = report.replacedKeys.join(', ');
    const count = report.total;
    const phrases =
      report.repairs.length > 0 ? report.repairs.join(', ') : 'the text was re-read as JSON';
    // "slip", not "escape slip": the call-tail repair is a structural one.
    sentences.push(
      `Note: ${keys} arrived as JSON text with ${count} slip${count === 1 ? '' : 's'}; read as: ${phrases}`,
    );
  }
  for (const restored of report.restored ?? []) {
    const listed =
      restored.moreEntries > 0
        ? `${restored.entries.join(', ')} and ${restored.moreEntries} more`
        : restored.entries.join(', ');
    const word = restored.entries.length === 1 && restored.moreEntries === 0 ? 'entry' : 'entries';
    sentences.push(
      `Note: ${restored.key} ${word} ${listed} held control characters decoded from JSON escapes; restored ${restored.escapes.join(', ')}.`,
    );
  }
  if (sentences.length === 0) return undefined;
  return sentences.join('\n');
}
