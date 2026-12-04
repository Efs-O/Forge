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
);
