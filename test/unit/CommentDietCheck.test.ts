import { describe, expect, it } from 'vitest';
import {
  checkFile,
  codeTokens,
  directives,
  parseArgs,
  seeShas,
} from '../../scripts/comment-diet-check.mjs';

/** A file name only decides `.ts`/`.tsx` parsing here; nothing is read from disk. */
const TS = 'a.ts';
const TSX = 'a.tsx';

/** Call `checkFile` with a file name, so each case reads as its own change. */
const change = (oldText: string, newText: string, fileName = TS) =>
  checkFile({ oldText, newText, fileName });

/** A doc comment on an exported function, the kind a diet commit shortens. */
const LONG_DOC = [
  '/**',
  ' * Does the thing.',
  ' *',
  ' * An incident story: measured 2026-11-01 on a fake pool, the retry fired',
  ' * twice because the lease was still held, so the guard below exists.',
  ' */',
  'export function thing(x: number): number {',
  '  return x + 1;',
  '}',
  '',
].join('\n');

describe('comment-diet-check: the code tokens it compares', () => {
  it('excludes comments and keeps every other token, in order', () => {
    expect(codeTokens('// why\nexport const a = 1; /* trailing */')).toEqual([
      { kind: 'ExportKeyword', text: 'export' },
      { kind: 'ConstKeyword', text: 'const' },
      { kind: 'Identifier', text: 'a' },
      { kind: 'FirstAssignment', text: '=' },
      { kind: 'FirstLiteralToken', text: '1' },
      { kind: 'SemicolonToken', text: ';' },
      { kind: 'EndOfFileToken', text: '' },
    ]);
  });

  it('keeps a template string as tokens whose text survives the ${…} expression', () => {
    // A bare `ts.createScanner` reads the `}` that closes `${x}` as a brace, so
    // the text after it would be compared as code. The AST keeps it in one
    // token, which is what makes a prompt line inside a template a string.
    expect(codeTokens('const s = `a${x}b // keep this`;')).toEqual([
      { kind: 'ConstKeyword', text: 'const' },
      { kind: 'Identifier', text: 's' },
      { kind: 'FirstAssignment', text: '=' },
      { kind: 'TemplateHead', text: '`a${' },
      { kind: 'Identifier', text: 'x' },
      { kind: 'LastTemplateToken', text: '}b // keep this`' },
      { kind: 'SemicolonToken', text: ';' },
      { kind: 'EndOfFileToken', text: '' },
    ]);
  });

  it('drops a JSDoc block from the token stream', () => {
    const texts = codeTokens(LONG_DOC).map((token) => token.text);

    expect(texts.some((text) => text.includes('incident'))).toBe(false);
    expect(texts).toContain('export');
  });
});

describe('comment-diet-check: the directives it pins in place', () => {
  it('reads an eslint-disable above code, with the code tokens before it', () => {
    expect(directives('// eslint-disable-next-line no-console\nconsole.log(1);\n')).toEqual([
      { text: '// eslint-disable-next-line no-console', tokensBefore: 0 },
    ]);
  });

  it('reads an eslint-disable after code on the same line', () => {
    expect(directives('console.log(1); // eslint-disable-line no-console\n')).toEqual([
      { text: '// eslint-disable-line no-console', tokensBefore: 7 },
    ]);
  });

  it('reads a prettier-ignore block comment', () => {
    expect(directives('/* prettier-ignore */\nconst y = 1;\n')).toEqual([
      { text: '/* prettier-ignore */', tokensBefore: 0 },
    ]);
  });

  it('finds a directive whose comment sits before a block-closing brace', () => {
    // `node.forEachChild` skips tokens, and this comment is leading trivia of
    // the `}`: a node-only walk reads it as "no directive here".
    // 11 tokens precede it, not 9: an empty parameter list and an empty
    // argument list each contribute a zero-width `SyntaxList` leaf.
    expect(
      directives('function f() {\n  g();\n  // eslint-disable-next-line no-console\n}\n'),
    ).toEqual([{ text: '// eslint-disable-next-line no-console', tokensBefore: 11 }]);
  });
});

describe('comment-diet-check: (see <sha>) pointers', () => {
  it('reads every sha inside a comment, and not one inside a string', () => {
    const source = [
      '// shortened after the incident (see abc1234)',
      '/* two: (see 1234567890ab) */',
      "const note = 'not a comment (see 9999999)';",
    ].join('\n');
    expect([...seeShas(source)]).toEqual(['abc1234', '1234567890ab']);
  });
});

describe('comment-diet-check: changes that are only comments', () => {
  it('accepts a comment added', () => {
    expect(change('export const a = 1;\n', '// why it is a const\nexport const a = 1;\n')).toEqual(
      [],
    );
  });

  it('accepts a comment removed', () => {
    expect(change('// why it is a const\nexport const a = 1;\n', 'export const a = 1;\n')).toEqual(
      [],
    );
  });

  it('accepts a line comment reworded and shortened', () => {
    expect(
      change(
        'export const a = 1; // an old explanation of the value, in several words\n',
        'export const a = 1; // the value\n',
      ),
    ).toEqual([]);
  });

  it('accepts a block comment shortened', () => {
    expect(
      change(
        '/*\n * A long reason.\n * More of it, on more lines.\n */\nexport const a = 1;\n',
        '/* The reason. */\nexport const a = 1;\n',
      ),
    ).toEqual([]);
  });

  it('accepts a JSDoc block on an exported function shortened to one line', () => {
    const shortened = [
      '/** Does the thing; the guard below is the rule the incident taught. (see abc1234) */',
      'export function thing(x: number): number {',
      '  return x + 1;',
      '}',
      '',
    ].join('\n');
    expect(change(LONG_DOC, shortened)).toEqual([]);
  });

  it('accepts a directive left in place while the comment above it is deleted', () => {
    expect(
      change(
        '// an explanation that says nothing\n// eslint-disable-next-line no-console\nconsole.log(1);\n',
        '// eslint-disable-next-line no-console\nconsole.log(1);\n',
      ),
    ).toEqual([]);
  });
});

describe('comment-diet-check: changes a diet commit must never make', () => {
  it('reports a comment-looking prompt line in a template string, before an expression', () => {
    const oldText = 'const prompt = `\n// keep this\nstep ${name}\n`;\n';
    const newText = 'const prompt = `\n// keep THAT\nstep ${name}\n`;\n';
    const problems = change(oldText, newText);

    expect(problems.map((problem) => problem.kind)).toEqual(['code-diff']);
    expect(problems[0].oldToken).toContain('// keep this');
    expect(problems[0].newToken).toContain('// keep THAT');
  });

  it('reports a prompt line in the part of a template after an expression', () => {
    const oldText = 'const prompt = `\nhead ${name}\n * step\n`;\n';
    const newText = 'const prompt = `\nhead ${name}\n * STEP\n`;\n';
    const problems = change(oldText, newText);

    expect(problems.map((problem) => problem.kind)).toEqual(['code-diff']);
    expect(problems[0].oldToken).toContain(' * step');
    expect(problems[0].newToken).toContain(' * STEP');
  });

  it('reports a changed string literal, with its exact object', () => {
    expect(change("const a = 'x';\n", "const a = 'y';\n")).toEqual([
      {
        file: TS,
        kind: 'code-diff',
        index: 3,
        oldToken: "'x'",
        newToken: "'y'",
        oldLine: 1,
        oldColumn: 11,
        newLine: 1,
        newColumn: 11,
        message: 'a.ts: code changed at token 3 (old 1:11 / new 1:11): "\'x\'" vs "\'y\'"',
      },
    ]);
  });

  it('reports a renamed identifier', () => {
    const problems = change('function foo() {}\nfoo();\n', 'function bar() {}\nbar();\n');

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ kind: 'code-diff', oldToken: 'foo', newToken: 'bar' });
  });

  it('reports an eslint-disable whose text changes', () => {
    const problems = change(
      '// eslint-disable-next-line no-console\nconsole.log(1);\n',
      '// eslint-disable-next-line no-console -- because\nconsole.log(1);\n',
    );

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      kind: 'directive-diff',
      oldText: '// eslint-disable-next-line no-console',
      newText: '// eslint-disable-next-line no-console -- because',
      oldTokensBefore: 0,
      newTokensBefore: 0,
    });
  });

  it('reports an eslint-disable that moves below the statement it disables, exactly', () => {
    expect(
      change(
        '// eslint-disable-next-line no-console\nconsole.log(a);\n',
        'console.log(a);\n// eslint-disable-next-line no-console\n',
      ),
    ).toEqual([
      {
        file: TS,
        kind: 'directive-diff',
        index: 0,
        oldText: '// eslint-disable-next-line no-console',
        newText: '// eslint-disable-next-line no-console',
        oldTokensBefore: 0,
        newTokensBefore: 7,
        message:
          'a.ts: directive 0 moved or changed: old "// eslint-disable-next-line no-console" ' +
          'after 0 code tokens vs new "// eslint-disable-next-line no-console" after 7 code tokens',
      },
    ]);
  });

  it('reports an eslint-disable that is removed', () => {
    const problems = change(
      '// eslint-disable-next-line no-console\nconsole.log(1);\n',
      'console.log(1);\n',
    );

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      kind: 'directive-diff',
      newText: null,
      newTokensBefore: null,
    });
  });

  it('reports changed JSX text in a .tsx file, exactly', () => {
    expect(change('const el = <div>hello</div>;\n', 'const el = <div>world</div>;\n', TSX)).toEqual(
      [
        {
          file: TSX,
          kind: 'code-diff',
          index: 7,
          oldToken: 'hello',
          newToken: 'world',
          oldLine: 1,
          oldColumn: 17,
          newLine: 1,
          newColumn: 17,
          message: 'a.tsx: code changed at token 7 (old 1:17 / new 1:17): "hello" vs "world"',
        },
      ],
    );
  });

  it('accepts a comment change in a .tsx file', () => {
    expect(
      change('// why\nconst el = <div>hello</div>;\n', 'const el = <div>hello</div>;\n', TSX),
    ).toEqual([]);
  });
});

describe('comment-diet-check: the sha a shortened comment points at', () => {
  it('reports a new (see <sha>) that does not resolve, exactly', () => {
    expect(
      checkFile({
        oldText: '// nothing here yet\nexport const a = 1;\n',
        newText: '// the rule the incident taught (see abc1234)\nexport const a = 1;\n',
        fileName: TS,
        shaExists: () => false,
      }),
    ).toEqual([
      {
        file: TS,
        kind: 'unknown-sha',
        sha: 'abc1234',
        message: 'a.ts: new (see abc1234) is not a commit in this repository',
      },
    ]);
  });

  it('accepts a new (see <sha>) that resolves', () => {
    expect(
      checkFile({
        oldText: '// nothing here yet\nexport const a = 1;\n',
        newText: '// the rule the incident taught (see abc1234)\nexport const a = 1;\n',
        fileName: TS,
        shaExists: (sha) => sha === 'abc1234',
      }),
    ).toEqual([]);
  });

  it('does not re-check a sha the old text already had', () => {
    const asked: string[] = [];
    const shaExists = (sha: string) => {
      asked.push(sha);
      return false;
    };
    const text = '// the rule (see abc1234)\nexport const a = 1;\n';

    expect(checkFile({ oldText: text, newText: text, fileName: TS, shaExists })).toEqual([]);
    expect(asked).toEqual([]);
  });
});

describe('comment-diet-check: the command line', () => {
  it('defaults the base to HEAD and takes the rest as files', () => {
    expect(parseArgs([])).toEqual({ base: 'HEAD', files: [] });
  });

  it('reads --base with a space or with an equals sign', () => {
    expect(parseArgs(['--base', 'HEAD~1', 'src/a.ts'])).toEqual({
      base: 'HEAD~1',
      files: ['src/a.ts'],
    });
    expect(parseArgs(['--base=HEAD~2'])).toEqual({ base: 'HEAD~2', files: [] });
  });
});
