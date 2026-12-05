import js from '@eslint/js';
import prettierRecommended from 'eslint-plugin-prettier/recommended';
import tseslint from 'typescript-eslint';

const tsFiles = ['**/*.{ts,tsx}'];
const withTsFiles = (config) => ({ ...config, files: tsFiles });

export default tseslint.config(
  {
    ignores: [
      'dist/',
      'node_modules/',
      'webview-ui/vendor/',
      '**/*.js',
      '**/*.mjs',
      '**/*.cjs',
    ],
  },
  {
    linterOptions: {
      reportUnusedDisableDirectives: 'error',
    },
  },
  withTsFiles(js.configs.recommended),
  ...tseslint.configs.recommended.map(withTsFiles),
  withTsFiles(prettierRecommended),
  {
    files: tsFiles,
    languageOptions: {
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
        project: ['./tsconfig.json', './webview-ui/tsconfig.json'],
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^BENCHMARK_ARMS$',
          // `const { gone, ...rest } = value` means "drop gone", so the dropped
          // name is not an unused variable. 9 test files use that idiom.
          ignoreRestSiblings: true,
        },
      ],
      // These rules were added to the v8 recommended set after the v7 baseline.
      '@typescript-eslint/no-empty-object-type': 'off',
      '@typescript-eslint/no-unused-expressions': 'off',
      'no-console': 'warn',
      'no-constant-condition': [
        'error',
        {
          checkLoops: false,
        },
      ],
      'max-lines': [
        'error',
        {
          max: 500,
          skipBlankLines: true,
          skipComments: true,
        },
      ],
      'max-params': ['error', 7],
      'no-empty': [
        'error',
        {
          allowEmptyCatch: false,
        },
      ],
    },
  },
  {
    // Audit item 2: JSON from outside the process is parsed as `unknown` and
    // checked with a schema or a type guard. `jsonInput.ts` owns the parse.
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/tools/jsonInput.ts'],
    rules: {
      'no-restricted-properties': [
        'error',
        {
          object: 'JSON',
          property: 'parse',
          message:
            'Use parseJsonValue or parseJson from src/tools/jsonInput.ts and check the unknown result',
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "TSAsExpression[typeAnnotation.type!='TSUnknownKeyword'] > CallExpression[callee.name=/^parseJson(Value)?$/]",
          message: 'Check the parsed value with a schema or a type guard; do not cast it',
        },
        {
          selector:
            "TSTypeAssertion[typeAnnotation.type!='TSUnknownKeyword'] > CallExpression[callee.name=/^parseJson(Value)?$/]",
          message: 'Check the parsed value with a schema or a type guard; do not cast it',
        },
        {
          // `Response.json()` answers `Promise<any>`, so the parse belongs in
          // `jsonInput.ts` and the value has to be checked after it arrives.
          selector:
            "CallExpression[callee.type='MemberExpression'][callee.property.name='json'][arguments.length=0]",
          message:
            'Use readResponseJson from src/tools/jsonInput.ts and check the unknown result',
        },
        {
          // The descendant form, so a `.catch(...)` chain or a cast with no
          // `await` in front of it is caught too: `readResponseJson(r) as T`
          // is the same unchecked cast the rule above refuses.
          selector:
            "TSAsExpression[typeAnnotation.type!='TSUnknownKeyword'] CallExpression[callee.name='readResponseJson']",
          message: 'Check the parsed value with a schema or a type guard; do not cast it',
        },
        {
          selector:
            "TSTypeAssertion[typeAnnotation.type!='TSUnknownKeyword'] CallExpression[callee.name='readResponseJson']",
          message: 'Check the parsed value with a schema or a type guard; do not cast it',
        },
      ],
    },
  },
  {
    // Test files are typed by tsconfig.test.json (tsconfig.json excludes test/).
    files: ['test/**/*.{ts,tsx}'],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.test.json'],
      },
    },
    rules: {
      // Owner, 2026-12-04: tests are exempt. A long case table is one concern.
      'max-lines': 'off',
    },
  },
  {
    // Audit re-score fix 4: in the extension host a bare `void promise` drops its
    // rejection where nobody can see it, so `src` refuses the bare `void` and
    // requires logDetachedRejection (src/util/detachedPromise.ts). The webview has
    // no host logger, so `webview-ui/src` keeps the default `ignoreVoid: true`.
    files: ['src/**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: false }],
    },
  },
  // Clone-ready code-shape rules: these five apply to the code a cloner reads
  // (`src`, `webview-ui/src`) and never to the shared `**/*.{ts,tsx}` block,
  // because `test/` alone would add 2,925 unsafe casts and 479 functions over
  // 100 lines, and `npm run lint` would go red on the first clone.
  // `no-unsafe-type-assertion` and `no-non-null-assertion`: a cast or a `!` is
  // a claim the checker cannot verify, so a new one is refused.
  // `max-lines-per-function` 100, `complexity` 20, `max-depth` 4: a body a
  // reader cannot hold in one screen is where the next split belongs.
  // The old code is ratcheted, not fixed at once: `eslint-suppressions.json`
  // holds today's per-file counts, so a file may only get better. Prune per
  // folder (`npx eslint <folder> --prune-suppressions`), then `npm run
  // ceiling:sync`; `--suppress-rule` only ever on one new path (a move or a
  // split), never `--suppress-all`. `test/unit/SuppressionsShrink.test.ts`
  // refuses a rule total above `test/fixtures/suppressions-ceiling.json`.
  {
    files: ['src/**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-unnecessary-type-assertion': 'error',
      '@typescript-eslint/no-unsafe-type-assertion': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      'max-lines-per-function': ['error', { max: 100, skipBlankLines: true, skipComments: true }],
      complexity: ['error', 20],
      'max-depth': ['error', 4],
    },
  },
  {
    files: ['webview-ui/src/**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-unnecessary-type-assertion': 'error',
      '@typescript-eslint/no-unsafe-type-assertion': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      'max-lines-per-function': ['error', { max: 100, skipBlankLines: true, skipComments: true }],
      complexity: ['error', 20],
      'max-depth': ['error', 4],
    },
  },
  {
    // Three src files bridge a DOM-lib type to Node's: an undici `Response`
    // returned as `Promise<Response>` (`localLlamaFetch.ts`, `webFetchSsrf.ts`)
    // and a fetch body handed to `Readable.fromWeb` (`jobsFetch.ts`).
    // `tsconfig.json` has no DOM lib, so it resolves those globals to Node's own
    // and `no-unnecessary-type-assertion` reads the bridge as a no-op, while
    // `webview-ui/tsconfig.json` and `tsconfig.test.json` (both lib DOM) reject
    // the value without the assertion. The rule is off for these three files
    // only; the five ratchet rules above still apply to them.
    files: [
      'src/jobs/jobsFetch.ts',
      'src/llm/localLlamaFetch.ts',
      'src/tools/webFetchSsrf.ts',
    ],
    rules: {
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
    },
  },
);
