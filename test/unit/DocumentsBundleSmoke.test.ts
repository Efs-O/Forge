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
