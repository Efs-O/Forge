import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Nothing in the shipped sources may still teach an argument that phase 1 retired.
 *
 * `docs/plans/STANDARD_TOOL_SHAPES_PLAN.md` renamed tool arguments once and refused the
 * old spellings at the call boundary. A model that copies `old_str` or `timeout_ms` out of
 * a prompt line, a tip or its own workspace `FORGE.md` gets a refusal round and then the
 * right shape, so the cost of a stale sentence is one round per occurrence — paid again on
 * every later chat, because tips are pinned into the chat and `/init` copies the starter.
 * This test is the CI-enforced check for those two ledger rows: the files new pins and new
 * `/init` files are generated from have to be clean.
 *
 * Scope is the plan's: the string literals of `src/tools/`, `src/sidebar/`, `src/agent/`
 * and `src/benchmark/`, plus the whole text of `config/templates/builtin/`, `resources/`
 * and the root `FORGE.md`. Comments and Markdown prose in source files are skipped: they
 * never reach a model. A hit outside the refusal table and the allowlist below fails CI.
 */

const REPO = path.resolve(__dirname, '..', '..');

const SOURCE_DIRS = ['src/tools', 'src/sidebar', 'src/agent', 'src/benchmark'];
const TEXT_DIRS = ['config/templates/builtin', 'resources'];
/** Root `FORGE.md` is machine-local (gitignored), so a missing one is skipped, not failed. */
const TEXT_FILES = ['FORGE.md'];

/**
 * A retired name and the shape that replaced it. `old_str`/`new_str` must not match
 * `old_string`/`new_string`, and `background: true` must not match the new
 * `run_in_background: true`, so both carry guards.
 */
const RETIRED: readonly { readonly name: string; readonly re: RegExp }[] = [
  { name: 'old_str', re: /\bold_str(?!ing)\b/ },
  { name: 'new_str', re: /\bnew_str(?!ing)\b/ },
  { name: 'start_line', re: /\bstart_line\b/ },
  { name: 'end_line', re: /\bend_line\b/ },
  { name: 'timeout_ms', re: /\btimeout_ms\b/ },
  { name: 'background=true', re: /(?<![a-z_])background=true/ },
  { name: 'background: true', re: /(?<![a-z_])background:\s*true/ },
];

/**
 * Every place a retired name is allowed to survive, with its reason. A tool that owns the
 * name for real, a config field that was never a tool argument, a reader of saved calls
 * that must keep accepting the old shape, and the refusal table that has to name what it
 * refuses. An entry that stops matching is reported too: a stale exception is how a real
 * gap hides.
 */
const ALLOWED: readonly { readonly file: string; readonly reason: string }[] = [
  {
    file: 'src/tools/argumentAliases.ts',
    reason: 'the refusal table: it must name the retired keys it refuses',
  },
  {
    file: 'src/tools/gitReadTool.ts',
    reason: 'git_read blame owns start_line/end_line; they were never read_file arguments',
  },
  {
    file: 'src/tools/gitReadTools.ts',
    reason: 'git_read blame range handling, same arguments as its schema',
  },
  {
    file: 'src/tools/structuredEditTool.ts',
    reason: 'apply_line_edits owns start_line/end_line (one-based line spans)',
  },
  {
    file: 'src/tools/imageGeneration/upscaleImageTool.ts',
    reason: 'image_generation.upscale.timeout_ms is a config field, not a tool argument',
  },
  {
    file: 'src/tools/imageSearch/imageSearchTool.ts',
    reason: 'image_search.timeout_ms is a config field, not a tool argument',
  },
  {
    file: 'src/agent/staleReadSupersede.ts',
    reason: 'history reader: a saved pre-switch read_file call keeps start_line/end_line',
  },
  {
    file: 'src/benchmark/terminalTools.ts',
    reason: 'the benchmark keeps run_tests, which was never reshaped and keeps timeout_ms',
  },
  {
    file: 'resources/tips/CODING_TIPS.md',
    reason: 'tips: owner-sorted in a later lane',
  },
];

function walk(dir: string, out: string[]): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (!entry.name.endsWith('.map')) out.push(full);
  }
  return out;
}

function filesUnder(dir: string): string[] {
  const full = path.join(REPO, dir);
  return fs.existsSync(full) && fs.statSync(full).isDirectory() ? walk(full, []) : [];
}

/**
 * The code part of one source line: block comments dropped, the line comment cut, and only
 * lines that carry a quote are returned at all — a retired name outside a string literal is
 * a local identifier or a property of a tool that owns it, and never text a model reads.
 */
function codePart(line: string, state: { inBlock: boolean }): string | undefined {
  const trimmed = line.trimStart();
  if (state.inBlock) {
    const close = trimmed.indexOf('*/');
    if (close === -1) return undefined;
    state.inBlock = false;
    return trimmed.slice(close + 2);
  }
  if (trimmed.startsWith('//') || trimmed.startsWith('*')) return undefined;
  if (trimmed.startsWith('/*')) {
    state.inBlock = true;
    return undefined;
  }
  let code = line;
  const slash = code.indexOf('//');
  if (slash > 0) {
    const before = code.slice(0, slash);
    // A `//` inside a string is part of the text (a URL, a path); an even number of quotes
    // before it means it opened and closed, so this one starts a comment.
    if ((before.match(/['"`]/g) ?? []).length % 2 === 0) code = before;
  }
  return /['"`]/.test(code) ? code : undefined;
}

interface Hit {
  readonly file: string;
  readonly line: number;
  readonly token: string;
  readonly text: string;
}

function scan(): Hit[] {
  const hits: Hit[] = [];
  const textFiles = [
    ...TEXT_DIRS.flatMap((dir) => filesUnder(dir)),
    ...TEXT_FILES.map((file) => path.join(REPO, file)).filter((file) => fs.existsSync(file)),
  ];
  const sourceFiles = SOURCE_DIRS.flatMap((dir) => filesUnder(dir));
  for (const absolute of [...sourceFiles, ...textFiles]) {
    const isText = textFiles.includes(absolute);
    const relative = path.relative(REPO, absolute).replace(/\\/g, '/');
    const state = { inBlock: false };
    const lines = fs.readFileSync(absolute, 'utf8').split(/\r?\n/);
    lines.forEach((raw, index) => {
      const code = isText ? raw : codePart(raw, state);
      if (code === undefined) return;
      for (const retired of RETIRED) {
        if (retired.re.test(code))
          hits.push({ file: relative, line: index + 1, token: retired.name, text: code.trim() });
      }
    });
  }
  return hits;
}

describe('retired argument wording (STANDARD_TOOL_SHAPES_PLAN.md phase 1 task 7)', () => {
  it('finds retired argument names in the scanned sources (the scan is not a no-op)', () => {
    // The allowlist below is what makes this gate pass; if the scan stopped matching
    // anything at all, the gate would pass for the wrong reason too.
    expect(scan().length).toBeGreaterThan(0);
  });

  it('teaches no retired argument name outside the refusal table and the allowlist', () => {
    const allowed = new Map(ALLOWED.map((entry) => [entry.file, entry.reason]));
    const hits = scan().filter((hit) => !allowed.has(hit.file));
    expect(
      hits.map((hit) => `${hit.file}:${hit.line} [${hit.token}] ${hit.text.slice(0, 120)}`),
    ).toEqual([]);
  });

  it('keeps every allowlist entry earning its place', () => {
    const seen = new Set(scan().map((hit) => hit.file));
    const stale = ALLOWED.filter((entry) => !seen.has(entry.file)).map(
      (entry) => `${entry.file} is allowlisted (${entry.reason}) but holds no retired name`,
    );
    expect(stale).toEqual([]);
  });
});
