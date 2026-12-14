/**
 * The gate for F-01/F-10: reading a PDF from the *bundle*, where `node_modules`
 * cannot resolve and there is no real `import.meta.url`. Every other PDF test
 * imports `src/documents` through vitest, which loads pdf.js as ESM and finds
 * `@napi-rs/canvas`'s `DOMMatrix` in the repo's `node_modules` — so all of them
 * were green while every `read_file` on a PDF in the installed extension failed
 * with `PDF parse error: DOMMatrix is not defined`.
 *
 * This test runs the bundler and a real node child, so it is deliberately slow
 * and asserts the whole child output rather than a mock.
 */
import { spawnSync } from 'child_process';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../scripts/documents-bundle-smoke.mjs', import.meta.url));

describe('documents bundle smoke test (F-01, F-10)', () => {
  // Bundles pdf.js and starts a real node child, so it is not a 5 s test:
  // 499 ms standalone (14:25, .forge/tmp/fix-a-vitest-smoke-1.log), and the full
  // CI run has ~900 files competing for the machine.
  it('reads a one-page and a two-page PDF from a bundle with no node_modules above it', () => {
    const result = spawnSync(process.execPath, [script], { encoding: 'utf8', maxBuffer: 8 << 20 });
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    expect(
      { status: result.status, signal: result.signal, output },
      `documents-bundle-smoke.mjs failed:\n${output}`,
    ).toMatchObject({ status: 0, signal: null });
    expect(output).toContain('isolated: @napi-rs/canvas unresolvable');
    expect(output).toContain('isolated: pdfjs-dist unresolvable');
    expect(output).toContain('READ sample.pdf OK');
    expect(output).toContain('READ two-page.pdf OK');
    expect(output).toContain('--- page 2 ---\nSecond page text');
    expect(output).toContain('documents-bundle-smoke: PDFs read');
  }, 120_000);
});

describe('the build-options split (F-10, review 2026-12-14)', () => {
  // The options used to be exported from `esbuild.config.mjs` behind an
  // "am I the main module?" guard. Node realpaths the main module, so when the
  // repo is reached through a junction (Windows) or a symlink (POSIX)
  // `import.meta.url` names the target while `argv[1]` keeps the link path: the
  // guard answered false, `npm run build` exited 0 having built nothing, and the
  // old `dist/` shipped. The options now live in `scripts/esbuild-options.mjs`,
  // which has no side effects and therefore needs no guard, so the failure mode
  // is gone rather than narrowed — and these two pins keep it gone.
  it('leaves esbuild.config.mjs with no main-module guard that could be defeated', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../esbuild.config.mjs', import.meta.url)),
      'utf8',
    );
    // Comments are dropped first: the file explains the defect it no longer has,
    // and that prose names `import.meta.url` on purpose.
    const code = source
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//'))
      .join('\n');
    expect(code, 'esbuild.config.mjs must not compare import.meta.url again').not.toMatch(
      /import\.meta\.url/u,
    );
    expect(code, 'the build has to run when the file is invoked').toContain('build().catch(');
  });

  it('keeps scripts/esbuild-options.mjs free of the bundler, so importing it builds nothing', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../scripts/esbuild-options.mjs', import.meta.url)),
      'utf8',
    );
    expect(source, 'importing the options must not start a build').not.toMatch(/from 'esbuild'/u);
  });
});
