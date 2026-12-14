/**
 * The committed PDF fixtures are byte-reproducible from
 * `test/fixtures/documents/generate-fixtures.mjs`. That matters because the
 * bundle smoke gate (F-01/F-10) asserts the *exact* text each one answers with:
 * if a fixture could drift, a green gate would no longer mean the shipped read
 * path works against the bytes in the repo.
 *
 * The generator is run into a temp folder, never into the repo, so a drift fails
 * the test instead of rewriting a tracked file mid-CI.
 */
import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

const fixtureDir = fileURLToPath(new URL('../fixtures/documents', import.meta.url));
const generator = join(fixtureDir, 'generate-fixtures.mjs');
const PDF_FIXTURES = ['sample.pdf', 'two-page.pdf', 'scanned.pdf'];

describe('the committed PDF fixtures (F-01, F-10)', () => {
  it('regenerate byte-for-byte from the generator', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'forge-documents-fixtures-'));
    try {
      const result = spawnSync(process.execPath, [generator, tempDir], {
        encoding: 'utf8',
        maxBuffer: 8 << 20,
      });
      expect(
        { status: result.status, stderr: result.stderr },
        `generate-fixtures.mjs failed:\n${result.stdout}\n${result.stderr}`,
      ).toMatchObject({ status: 0, stderr: '' });
      for (const name of PDF_FIXTURES) {
        const committed = readFileSync(join(fixtureDir, name));
        const regenerated = readFileSync(join(tempDir, name));
        expect(
          regenerated.equals(committed),
          `${name} (${committed.length} bytes committed) is not what the generator produces ` +
            `(${regenerated.length} bytes) — run node ${generator} and commit the result`,
        ).toBe(true);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
