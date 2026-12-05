/**
 * Lint rules that carry decisions this repo has already paid for, and that break
 * silently when someone "fixes" the config:
 * - `max-params` at 7: every function over that list takes one typed options
 *   object instead, so a new call site cannot add an eighth positional argument
 *   and reorder it by accident.
 * - `no-empty` with `allowEmptyCatch: false`: a `catch {}` with no statement is
 *   refused, so a swallowed failure has to be surfaced, logged, or explained in
 *   code rather than left blank.
 * - the audit item 2 block: `JSON.parse` is refused in `src` (only
 *   `jsonInput.ts` parses), and the `unknown` a parse returns may not be cast,
 *   so the next untrusted JSON parse has to be checked the way the B lanes
 *   checked the last 140.
 * The rules live in `eslint.config.mjs`. The first two are asserted as exact
 * options, since a wrong severity or a dropped option is the failure mode. The
 * JSON block is asserted by linting samples through ESLint's own `Linter`,
 * because its failure mode is a selector that stops matching and reports
 * nothing.
 */
import * as path from 'path';
import { Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import { beforeAll, describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..', '..');

/** One entry of the flat config array, as far as this file needs to see it. */
type ConfigBlock = {
  files?: string[];
  ignores?: string[];
  rules?: Record<string, unknown>;
};

let rules: Record<string, unknown>;
let jsonBlock: ConfigBlock;
let jsonRules: Linter.RulesRecord;

beforeAll(async () => {
  const module = await import(path.join(root, 'eslint.config.mjs'));
  const entries = module.default as ConfigBlock[];
  const config = entries.find(
    (entry) => entry.rules?.['max-params'] !== undefined && entry.rules['no-empty'] !== undefined,
  );
  if (!config?.rules) throw new Error('eslint.config.mjs has no rules config');
  rules = config.rules;
  const json = entries.find((entry) => entry.rules?.['no-restricted-properties'] !== undefined);
  if (!json?.rules) throw new Error('eslint.config.mjs has no JSON parsing rules config');
  jsonBlock = json;
  // The config file is plain JavaScript, so its export carries no rule types.
  jsonRules = json.rules as Linter.RulesRecord;
});

describe('eslint.config.mjs parameter and empty-block rules', () => {
  it('caps function parameters at 7', () => {
    expect(rules['max-params']).toEqual(['error', 7]);
  });

  it('refuses an empty catch block', () => {
    expect(rules['no-empty']).toEqual(['error', { allowEmptyCatch: false }]);
  });
});

/** The configured message of one option entry, read from the config so a reworded
 * rule cannot pass unnoticed: `no-restricted-properties` takes one object,
 * `no-restricted-syntax` a list of selectors. */
function blockMessage(rule: unknown, index: number): string {
  const options = rule as [string, unknown];
  const entry = Array.isArray(options[1]) ? options[1][index] : options[1];
  return (entry as { message: string }).message;
}

/** ESLint puts its own text before the configured message of `no-restricted-properties`. */
function restrictedMessage(message: string): string {
  return `'JSON.parse' is restricted from being used. ${message}`;
}

/**
 * The configured message of the `no-restricted-syntax` entry whose selector
 * contains `needle`. That rule's options are a flat list of `{ selector,
 * message }` entries after `'error'`, so the entry has to be found by what it
 * matches — a position would silently name whichever selector happens to sit
 * at that index.
 */
function syntaxMessage(needle: string): string {
  const options = jsonRules['no-restricted-syntax'] as [
    string,
    ...{ selector: string; message: string }[],
  ];
  const entries = options.slice(1) as { selector: string; message: string }[];
  const entry = entries.find((candidate) => candidate.selector.includes(needle));
  if (!entry) throw new Error(`no-restricted-syntax has no selector containing ${needle}`);
  return entry.message;
}

/** The message a sample is expected to trip. Read from the config at test time:
 * `beforeAll` has not run yet when the describe body collects the cases. */
function expectedMessage(rule: 'parse' | 'cast' | 'response'): string {
  if (rule === 'parse') {
    return restrictedMessage(blockMessage(jsonRules['no-restricted-properties'], 0));
  }
  if (rule === 'response') {
    return syntaxMessage("callee.property.name='json'");
  }
  return syntaxMessage('parseJson');
}

const linter = new Linter();

/** Lint one sample as a `.ts` file (the `<T>` cast form only parses as TypeScript,
 * not as a `.tsx` JSX element) with only the JSON block's rules and the
 * typescript-eslint parser, which needs no type information for these rules. */
function lintSample(code: string): Linter.LintMessage[] {
  return linter.verify(
    code,
    [
      {
        files: ['**/*.ts'],
        languageOptions: { parser: tseslint.parser, ecmaVersion: 2022, sourceType: 'module' },
        rules: jsonRules,
      },
    ],
    'sample.ts',
  );
}

describe('eslint.config.mjs JSON parsing rules', () => {
  it('applies to src and exempts jsonInput.ts, the one owner of the parse', () => {
    expect(jsonBlock.files).toEqual(['src/**/*.{ts,tsx}']);
    expect(jsonBlock.ignores).toEqual(['src/tools/jsonInput.ts']);
  });

  it('carries one message per rule, and a selector for each cast form', () => {
    expect(jsonRules['no-restricted-properties']).toEqual([
      'error',
      {
        object: 'JSON',
        property: 'parse',
        message:
          'Use parseJsonValue or parseJson from src/tools/jsonInput.ts and check the unknown result',
      },
    ]);
    const syntax = jsonRules['no-restricted-syntax'] as [
      string,
      { selector: string; message: string },
      { selector: string; message: string },
      { selector: string; message: string },
      { selector: string; message: string },
      { selector: string; message: string },
    ];
    expect(syntax).toHaveLength(6);
    expect(syntax[0]).toBe('error');
    expect(syntax[1].selector).toContain('TSAsExpression');
    expect(syntax[2].selector).toContain('TSTypeAssertion');
    expect(syntax[1].message).toBe(expectedMessage('cast'));
    expect(syntax[2].message).toBe(expectedMessage('cast'));
    expect(syntax[3].selector).toContain("callee.property.name='json'");
    expect(syntax[3].message).toBe(expectedMessage('response'));
    expect(syntax[4].selector).toContain('TSAsExpression');
    expect(syntax[4].selector).toContain("callee.name='readResponseJson'");
    expect(syntax[4].message).toBe(expectedMessage('cast'));
    expect(syntax[5].selector).toContain('TSTypeAssertion');
    expect(syntax[5].selector).toContain("callee.name='readResponseJson'");
    expect(syntax[5].message).toBe(expectedMessage('cast'));
  });

  const refused: { code: string; rule: 'parse' | 'cast' | 'response' }[] = [
    { code: 'JSON.parse(raw);', rule: 'parse' },
    { code: 'const a = JSON.parse(raw) as OutboxItem;', rule: 'parse' },
    { code: 'const b = parseJsonValue(raw) as OutboxItem;', rule: 'cast' },
    { code: 'const c = parseJsonValue(raw) as typeof parsed;', rule: 'cast' },
    { code: 'const d = <OutboxItem>parseJsonValue(raw);', rule: 'cast' },
    { code: 'const e = parseJson(raw) as JsonParseResult;', rule: 'cast' },
    { code: 'const f = await res.json();', rule: 'response' },
    { code: 'const g = res.json();', rule: 'response' },
    { code: 'const h = (await readResponseJson(r)) as Foo;', rule: 'cast' },
    { code: 'const i = (await readResponseJson(r).catch(() => ({}))) as Foo;', rule: 'cast' },
    { code: 'const j = readResponseJson(r) as Promise<Foo>;', rule: 'cast' },
    { code: 'const k = <Foo>(await readResponseJson(r));', rule: 'cast' },
  ];
  for (const { code, rule } of refused) {
    it(`refuses ${code}`, () => {
      const messages = lintSample(code);
      expect(messages).toHaveLength(1);
      expect(messages[0].message).toBe(expectedMessage(rule));
    });
  }

  const allowed: string[] = [
    'Schema.safeParse(parseJsonValue(raw));',
    'const v: unknown = parseJsonValue(raw);',
    'const w = parseJsonValue(raw) as unknown;',
    'const r = parseJson(raw);',
    'const x = x.json(1);',
    'const v2: unknown = await readResponseJson(r);',
    'Schema.safeParse(await readResponseJson(r));',
    'const w2 = (await readResponseJson(r)) as unknown;',
  ];
  for (const code of allowed) {
    it(`allows ${code}`, () => {
      expect(lintSample(code)).toEqual([]);
    });
  }
});

/**
 * `@typescript-eslint/no-floating-promises` needs type information, which this
 * file's snippet `Linter` does not have, so the rule is asserted as config: the
 * exact options, and that only `src` gets them. The failure mode this guards is
 * someone re-adding `ignoreVoid: true` (or dropping the block), which lets a
 * bare `void promise` back in: its rejection becomes an unhandled rejection the
 * extension host prints and nobody reads. The fix is `logDetachedRejection`
 * (src/util/detachedPromise.ts). `webview-ui/src` is exempt on purpose: the
 * webview has no host logger to write to.
 */
describe('detached promises', () => {
  let entries: ConfigBlock[];

  beforeAll(async () => {
    entries = (await import(path.join(root, 'eslint.config.mjs'))).default as ConfigBlock[];
  });

  const strict: [string, { ignoreVoid: boolean }] = ['error', { ignoreVoid: false }];

  it('refuses a bare void on a promise in src', () => {
    const block = entries.find(
      (entry) =>
        entry.files?.join() === 'src/**/*.{ts,tsx}' &&
        entry.rules?.['@typescript-eslint/no-floating-promises'] !== undefined &&
        entry.rules['no-restricted-properties'] === undefined,
    );
    if (!block?.rules) throw new Error('eslint.config.mjs has no detached-promise rules config');
    expect(block.rules['@typescript-eslint/no-floating-promises']).toEqual(strict);
  });

  it('turns the void exemption off for src only, never for the webview', () => {
    const strictBlocks = entries.filter(
      (entry) =>
        JSON.stringify(entry.rules?.['@typescript-eslint/no-floating-promises']) ===
        JSON.stringify(strict),
    );
    expect(strictBlocks).toHaveLength(1);
    expect(strictBlocks[0]?.files).toEqual(['src/**/*.{ts,tsx}']);
    // Every other block, including the ones that reach webview-ui/src, keeps the
    // rule's own default and so has no `ignoreVoid` option at all.
    for (const entry of entries) {
      if (entry === strictBlocks[0]) continue;
      const rule = entry.rules?.['@typescript-eslint/no-floating-promises'];
      const options = Array.isArray(rule) ? rule[1] : undefined;
      expect(options).not.toEqual({ ignoreVoid: false });
    }
  });
});
