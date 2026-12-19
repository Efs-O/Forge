import { createTestToolRegistry } from '../support/testToolRegistry';
/**
 * Covers the bounded repair that turns an array argument back into an array when
 * the model's hand-written JSON slipped on an escape
 * (`src/tools/jsonArgumentRepair.ts`). The fixtures are the real calls: the
 * `edits` string below is verbatim from `~/.forge/sessions/`
 * `c15dc8e3-e5a4-4e35-b72d-9d85cabfee8b.jsonl` row 149 (2026-11-21), one of the
 * 60 array arguments in the whole archive that arrived as text.
 */
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeApplyLineEditsTool } from '../../src/tools/structuredEditTool';
import {
  parseJsonArgumentText,
  repairDeclaredJsonArguments,
  restoreStringArrayItemEscapes,
  jsonArgumentRepairNote,
} from '../../src/tools/jsonArgumentRepair';

vi.mock('vscode', () => ({
  workspace: { workspaceFolders: [{ uri: { fsPath: process.cwd() } }] },
}));

// Two slips: a backslash standing right before a real line break, twice.
const BROKEN_EDITS =
  '[{"new_string": "    expect(findUnexpectedVsixFiles([\'skills-lab/media-inspect/SKILL.md\'])).toEqual([\\\n      \'skills-lab/media-inspect/SKILL.md\',\\\n    ]);\\n  });", "old_string": "    expect(\\n      findUnexpectedVsixFiles([\'skills-lab/media-inspect/SKILL.md\']),\\n    ).toEqual([\'skills-lab/media-inspect/SKILL.md\']);\\n  });"}]';

const target = path.join(process.cwd(), 'test', `json-arg-repair-${process.pid}.ts`);

afterEach(() => fs.rmSync(target, { force: true }));

describe('parseJsonArgumentText', () => {
  it('reads the verbatim broken edits string as the array it meant', () => {
    const parsed = parseJsonArgumentText(BROKEN_EDITS);
    expect(parsed).toBeDefined();
    const edits = parsed?.value as Array<{ old_string: string; new_string: string }>;
    expect(Array.isArray(edits)).toBe(true);
    expect(edits).toHaveLength(1);
    // The backslash before a real line break survives as a literal backslash,
    // and the line break itself survives as a line break. The `\n` escapes the
    // model wrote correctly also survive as line breaks.
    expect(edits[0].new_string).toContain(
      "toEqual([\\\n      'skills-lab/media-inspect/SKILL.md',\\\n    ]);",
    );
    expect(edits[0].new_string).toContain('\n  });');
    expect(parsed?.repairs).toHaveLength(4);
    expect(parsed?.repairs[0]).toContain('kept as a literal backslash at character');
    expect(parsed?.repairs[1]).toContain(
      'raw control character inside a string was escaped at character',
    );
  });

  it('keeps the backslash of a JavaScript-style apostrophe escape as a literal backslash', () => {
    const parsed = parseJsonArgumentText('[{"old_string": "GitHub\\\'s", "new_string": "x"}]');
    expect((parsed?.value as Array<{ old_string: string }>)[0].old_string).toBe("GitHub\\'s");
    expect(parsed?.repairs[0]).toContain('kept as a literal backslash at character 24');
  });

  it('escapes a raw control character inside a string so the strict re-read passes', () => {
    const parsed = parseJsonArgumentText('[{"old_string": "a\nb", "new_string": "x"}]');
    expect((parsed?.value as Array<{ old_string: string }>)[0].old_string).toBe('a\nb');
  });

  it('reads an ambiguous escape as a literal backslash plus the text', () => {
    const parsed = parseJsonArgumentText('[{"old_string": "\\const X = 1", "new_string": "x"}]');
    expect(parsed).toBeDefined();
    expect((parsed?.value as Array<{ old_string: string }>)[0].old_string).toBe('\\const X = 1');
  });

  it('returns the parsed value when the text was valid JSON all along', () => {
    const parsed = parseJsonArgumentText('[{"old_string": "a", "new_string": "b"}]');
    expect(parsed).toEqual({
      value: [{ old_string: 'a', new_string: 'b' }],
      repairs: [],
      total: 0,
    });
  });

  it('keeps a Python line continuation: backslash before a real newline stays a backslash + newline', () => {
    const parsed = parseJsonArgumentText('[{"old_string": "x = 1 + \\\n2", "new_string": "y"}]');
    expect((parsed?.value as Array<{ old_string: string }>)[0].old_string).toBe('x = 1 + \\\n2');
  });

  it('keeps a JS single-quote escape: backslash-apostrophe stays a backslash-apostrophe', () => {
    const parsed = parseJsonArgumentText('[{"old_string": "\'it\\\'s\'", "new_string": "y"}]');
    expect((parsed?.value as Array<{ old_string: string }>)[0].old_string).toBe("'it\\'s'");
  });

  it('keeps regex escapes: d, . and p{L} all survive with their backslashes', () => {
    const parsed = parseJsonArgumentText('[{"old_string": "/\\d+\\.\\p{L}/u", "new_string": "y"}]');
    expect((parsed?.value as Array<{ old_string: string }>)[0].old_string).toBe('/\\d+\\.\\p{L}/u');
  });

  it('passes valid JSON escapes through unchanged', () => {
    const parsed = parseJsonArgumentText('[{"old_string": "a\\nb\\"c\\\\dA", "new_string": "y"}]');
    expect(parsed?.total).toBe(0);
    expect((parsed?.value as Array<{ old_string: string }>)[0].old_string).toBe('a\nb"c\\dA');
  });
});

describe('a string with no raw control characters reads every backslash literally', () => {
  // R6 (2026-12-19, .forge/tmp/mt-tester-report-5.md): `generate_image` took
  // `reference_paths` as a JSON string with Windows separators. `\t` and `\r`
  // decoded into a TAB and a CR, while `\.` and `\m` are not escapes at all, so
  // the tool refused to read a path nobody wrote. A string that fails strict
  // parsing on its backslashes alone is source text: every backslash stays.
  it('keeps the exact R6 string as one path, exactly as typed', () => {
    const parsed = parseJsonArgumentText(String.raw`["\.forge\tmp\mt\r5-d1.png"]`);
    expect(parsed?.value).toEqual([String.raw`\.forge\tmp\mt\r5-d1.png`]);
    // `\.` and `\m` are invalid escapes; `\t` and `\r` are control escapes the
    // literal reading keeps — four slips, counted and reported as always.
    expect(parsed?.total).toBe(4);
    expect(parsed?.repairs[0]).toContain(
      'a backslash with no valid escape was kept as a literal backslash at character',
    );
    expect(parsed?.repairs[1]).toContain(
      'a control-character escape was kept as a literal backslash at character',
    );
  });

  it('leaves a cleanly parsing string array exactly as it is, escapes decoded', () => {
    // The literal reading only exists for text that failed strict parsing: here
    // `\\` is one backslash and nothing else changes.
    expect(parseJsonArgumentText('["a\\\\b.png"]')).toEqual({
      value: ['a\\b.png'],
      repairs: [],
      total: 0,
    });
    expect(parseJsonArgumentText('["x.png"]')).toEqual({ value: ['x.png'], repairs: [], total: 0 });
  });

  it('keeps a correct \\n literal once the same string proves its backslashes are source text', () => {
    // The one reading that changed: the `\q` slip proves the string is source
    // text, so the `\n` beside it stops decoding into a line break. Text that
    // carries raw control characters (the multi-line edit fixture above) keeps
    // decoding its `\n` escapes exactly as before.
    const parsed = parseJsonArgumentText('[{"old_string": "line1\\nline2\\q"}]');
    expect((parsed?.value as Array<{ old_string: string }>)[0].old_string).toBe('line1\\nline2\\q');
  });

  it('keeps \\" and \\\\ JSON-readable even in the literal reading', () => {
    // A literal `\"` would close the string early and break the parse; `\\`
    // stays one backslash. Both keep their JSON reading because they are never
    // ambiguous — only the control-character escapes stop decoding.
    const parsed = parseJsonArgumentText('[{"old_string": "he said \\"hi\\" twice\\\\end\\q"}]');
    expect((parsed?.value as Array<{ old_string: string }>)[0].old_string).toBe(
      'he said "hi" twice\\end\\q',
    );
  });
});

describe('repairDeclaredJsonArguments', () => {
  const properties = {
    path: { type: 'string' },
    edits: { type: 'array' },
    meta: { type: 'object' },
  };

  it('replaces a declared array that arrived as text, in place', () => {
    const args: Record<string, unknown> = { path: 'a.ts', edits: '[{"old_string": "a\'b"}]' };
    const report = repairDeclaredJsonArguments(properties, args);
    expect(report.replacedKeys).toEqual(['edits']);
    expect(args['edits']).toEqual([{ old_string: "a'b" }]);
  });

  it('never touches a declared string, nor an array-shaped value already parsed', () => {
    const args: Record<string, unknown> = {
      path: '[looks like an array]',
      edits: [{ old_string: 'a' }],
    };
    expect(repairDeclaredJsonArguments(properties, args).replacedKeys).toEqual([]);
    expect(args['path']).toBe('[looks like an array]');
    expect(args['edits']).toEqual([{ old_string: 'a' }]);
  });

  it('leaves a string that does not open like the declared shape', () => {
    const args: Record<string, unknown> = { meta: 'no braces here' };
    expect(repairDeclaredJsonArguments(properties, args).replacedKeys).toEqual([]);
    expect(args['meta']).toBe('no braces here');
  });
});

/**
 * Nine refusals in the session archive had one more shape than an escape slip:
 * the declared array was complete and valid, and what followed it was the end of
 * the whole tool call the model was still writing. `apply_line_edits`
 * `operations` with `], "path": "…"}` after the array (2c3d8f4c ×2, 571eaf46 —
 * `path` was absent from the call, so the model had nowhere else to put it), and
 * `ask_user` `questions` with one extra `}` — the call object's own brace (6).
 * The two tails are read; everything else is still refused.
 */
describe('the end of the tool call written inside an array value', () => {
  const applyLineEdits = { path: { type: 'string' }, operations: { type: 'array' } };
  const askUser = { questions: { type: 'array' } };
  const TAIL_PHRASE =
    "the end of the tool call, written inside this value, was read as the call's own arguments";

  it('reads the apply_line_edits shape and recovers path from the tail', () => {
    const args: Record<string, unknown> = {
      operations:
        '[{"expected_lines": ["| a |"], "start_line": 29, "end_line": 29}], "path": "HANDOFF.md"}',
    };
    const report = repairDeclaredJsonArguments(applyLineEdits, args);
    expect(args).toEqual({
      operations: [{ expected_lines: ['| a |'], start_line: 29, end_line: 29 }],
      path: 'HANDOFF.md',
    });
    expect(report.replacedKeys).toEqual(['operations', 'path']);
    expect(report.repairs).toContain(TAIL_PHRASE);
    expect(report.total).toBe(1);
  });

  it('reads the ask_user shape, where the tail is the call object’s own brace', () => {
    const args: Record<string, unknown> = {
      questions: '[{"question": "which?", "options": [{"label": "a"}, {"label": "b"}]}]}',
    };
    const report = repairDeclaredJsonArguments(askUser, args);
    expect(args).toEqual({
      questions: [{ question: 'which?', options: [{ label: 'a' }, { label: 'b' }] }],
    });
    expect(report.replacedKeys).toEqual(['questions']);
    expect(report.repairs).toContain(TAIL_PHRASE);
    expect(report.total).toBe(1);
  });

  it('still applies the existing escape repair to the head it reads', () => {
    const args: Record<string, unknown> = { edits: '[{"old_string": "x\\d y"}]}' };
    const report = repairDeclaredJsonArguments({ edits: { type: 'array' } }, args);
    expect(args).toEqual({ edits: [{ old_string: 'x\\d y' }] });
    expect(report.replacedKeys).toEqual(['edits']);
    expect(report.total).toBe(2); // the backslash slip, plus the tail
  });

  it('lets the apply_line_edits call through the registry instead of refusing it', () => {
    const args: Record<string, unknown> = {
      operations:
        '[{"start_line": 29, "end_line": 29, "expected_text": "| a |", "replacement_text": "| b |"}], "path": "HANDOFF.md"}',
    };
    expect(createTestToolRegistry().invalidArgs(makeApplyLineEditsTool(), args)).toBeUndefined();
    expect(args['path']).toBe('HANDOFF.md');
    expect(Array.isArray(args['operations'])).toBe(true);
  });

  it.each([
    ['a stray period', '[{"a": "x"}].'],
    ['a doubled close', '[{"a": "x"}]}]'],
    ['an undeclared key in the tail', '[{"a": "x"}], "nope": 1}'],
    ['a tail that does not parse', '[{"a": "x"}], "path": }'],
    ['brackets that never close', '[{"a": "x"}'],
    ['markup', '[{"a": "x"}]</parameter>'],
  ])('leaves %s alone so the existing refusal still runs', (_label, value) => {
    const args: Record<string, unknown> = { operations: value };
    expect(repairDeclaredJsonArguments(applyLineEdits, args).replacedKeys).toEqual([]);
    expect(args['operations']).toBe(value);
  });

  it('leaves the tail alone when the call already carries that key', () => {
    const value = '[{"a": "x"}], "path": "other"}';
    const args: Record<string, unknown> = { operations: value, path: 'a.ts' };
    expect(repairDeclaredJsonArguments(applyLineEdits, args).replacedKeys).toEqual([]);
    expect(args['operations']).toBe(value);
    expect(args['path']).toBe('a.ts');
  });

  it('leaves the tail alone when the head is not valid JSON on its own', () => {
    const value = '[{"a": "x["y"}], "path": "p"}';
    const args: Record<string, unknown> = { operations: value };
    expect(repairDeclaredJsonArguments(applyLineEdits, args).replacedKeys).toEqual([]);
    expect(args['operations']).toBe(value);
  });
});

describe('the verbatim broken array text, read and left alone', () => {
  // `edit_file` took `edits[]` until 2026-11-27, so this fixture — verbatim from
  // a session log — is the shape the repair was written for. The repair itself
  // is driven by the schema, so it is checked through a declared array argument
  // rather than through a tool that no longer has one.
  const properties = { file_path: { type: 'string' }, edits: { type: 'array' } };

  it('is read as the array it meant, in place, with the repairs counted', () => {
    const args: Record<string, unknown> = { file_path: target, edits: BROKEN_EDITS };
    const report = repairDeclaredJsonArguments(properties, args);
    expect(report.replacedKeys).toEqual(['edits']);
    expect(Array.isArray(args['edits'])).toBe(true);
    expect((args['edits'] as Array<{ old_string: string }>)?.[0]?.old_string).toContain(
      "findUnexpectedVsixFiles(['skills-lab/media-inspect/SKILL.md']),",
    );
  });

  it('leaves an unescaped double quote inside the code alone, so the type refusal runs', () => {
    const broken = '[{"new_string": "B["stone"]", "old_string": "y"}]';
    const args: Record<string, unknown> = { file_path: target, edits: broken };
    expect(repairDeclaredJsonArguments(properties, args).replacedKeys).toEqual([]);
    expect(args['edits']).toBe(broken);
  });
});

describe('restoreStringArrayItemEscapes', () => {
  // Strata's coerce_value (frontend.py:1112, outside this repo) decodes JSON text
  // engine-side, so ["C:\\new\\test.png"] arrives as a real array holding a LF and
  // a TAB where the model typed \n and \t. Each of the five control characters can
  // only have come from backslash plus that letter in these arrays — every declared
  // string array in src is a path or key list — so the mapping back is exact.
  const properties = {
    reference_paths: { type: 'array', items: { type: 'string' } },
    operations: { type: 'array', items: { type: 'object' } },
    path: { type: 'string' },
  };

  it('gives a real array its escapes back, in place, with the record', () => {
    const args: Record<string, unknown> = {
      reference_paths: ['C:\n' + 'ew\test.png', 'clean.png'],
    };
    const restored = restoreStringArrayItemEscapes(properties, args);
    expect(args['reference_paths']).toEqual(['C:\\new\\test.png', 'clean.png']);
    expect(restored).toEqual([
      { key: 'reference_paths', entries: [1], moreEntries: 0, escapes: ['\\n', '\\t'] },
    ]);
  });

  it('leaves an item holding a control character outside the five whole', () => {
    const args: Record<string, unknown> = { reference_paths: ['a\u0001b\tc'] };
    expect(restoreStringArrayItemEscapes(properties, args)).toEqual([]);
    expect(args['reference_paths']).toEqual(['a\u0001b\tc']);
  });

  it('never touches object items, plain strings, or non-string items', () => {
    const args: Record<string, unknown> = {
      operations: [{ note: 'a\nb' }],
      path: 'x\ny',
      reference_paths: [1, true],
    };
    expect(restoreStringArrayItemEscapes(properties, args)).toEqual([]);
    expect(args['operations']).toEqual([{ note: 'a\nb' }]);
    expect(args['path']).toBe('x\ny');
    expect(args['reference_paths']).toEqual([1, true]);
  });

  it('caps the reported entries and counts the rest', () => {
    const args: Record<string, unknown> = {
      reference_paths: ['\ta', '\tb', '\tc', '\td', '\te'],
    };
    const restored = restoreStringArrayItemEscapes(properties, args);
    expect(args['reference_paths']).toEqual(['\\ta', '\\tb', '\\tc', '\\td', '\\te']);
    expect(restored).toEqual([
      { key: 'reference_paths', entries: [1, 2, 3], moreEntries: 2, escapes: ['\\t'] },
    ]);
  });
});

describe('jsonArgumentRepairNote', () => {
  it('names the key, the slip count and the repair phrases', () => {
    const report = {
      replacedKeys: ['edits'],
      repairs: ['a backslash with no valid escape was kept as a literal backslash at character 41'],
      total: 1,
    };
    expect(jsonArgumentRepairNote(report)).toBe(
      'Note: edits arrived as JSON text with 1 slip; read as: a backslash with no valid escape was kept as a literal backslash at character 41',
    );
  });

  it('returns undefined when nothing was replaced', () => {
    expect(jsonArgumentRepairNote({ replacedKeys: [], repairs: [], total: 0 })).toBeUndefined();
  });

  it('names the restored entries and escapes in their own sentence', () => {
    const report = {
      replacedKeys: [],
      repairs: [],
      total: 0,
      restored: [{ key: 'reference_paths', entries: [1], moreEntries: 0, escapes: ['\\t', '\\n'] }],
    };
    expect(jsonArgumentRepairNote(report)).toBe(
      'Note: reference_paths entry 1 held control characters decoded from JSON escapes; restored \\t, \\n.',
    );
  });

  it('keeps both sentences when a repaired array also had items restored', () => {
    const report = {
      replacedKeys: ['reference_paths'],
      repairs: [],
      total: 0,
      restored: [{ key: 'reference_paths', entries: [1], moreEntries: 0, escapes: ['\\t'] }],
    };
    expect(jsonArgumentRepairNote(report)).toBe(
      'Note: reference_paths arrived as JSON text with 0 slips; read as: the text was re-read as JSON\n' +
        'Note: reference_paths entry 1 held control characters decoded from JSON escapes; restored \\t.',
    );
  });

  it('pins the "and N more" sentence for a capped entry list', () => {
    const report = {
      replacedKeys: [],
      repairs: [],
      total: 0,
      restored: [{ key: 'reference_paths', entries: [1, 2, 3], moreEntries: 2, escapes: ['\\t'] }],
    };
    expect(jsonArgumentRepairNote(report)).toBe(
      'Note: reference_paths entries 1, 2, 3 and 2 more held control characters decoded from JSON escapes; restored \\t.',
    );
  });
});
