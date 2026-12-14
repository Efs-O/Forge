/**
 * The shipped `office-files` dumper and the shipped `read_file` reader must agree
 * on the same bytes (F-06). `read_file` reads `sample.docx`, `sample.xlsx` and
 * `sample.pptx` from `test/fixtures/documents/` fine; the dumper used to answer
 * `ParseError('mismatched tag')`, `ParseError('unbound prefix')` and zero
 * sheets for the very same files, because it parsed strictly and the reader does
 * not. These cases run the real script against the real fixtures.
 *
 * CI has no Python (no workflow installs it), so the whole block skips on a
 * runner without one — and says so, rather than quietly passing.
 */
import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

const fixtureDir = fileURLToPath(new URL('../fixtures/documents', import.meta.url));
const script = fileURLToPath(
  new URL('../../resources/skills/office-files/scripts/office_dump.py', import.meta.url),
);

function pythonAvailable(): string | undefined {
  for (const command of ['python3', 'python']) {
    const probe = spawnSync(command, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0) return command;
  }
  return undefined;
}

const python = pythonAvailable();
if (!python) process.stdout.write('SKIP OfficeDumpSkill: no python on this runner\n');

describe.skipIf(!python)('the office-files dumper agrees with read_file (F-06)', () => {
  function run(...files: string[]): string {
    const result = spawnSync(python as string, [script, ...files], {
      encoding: 'utf8',
      maxBuffer: 8 << 20,
    });
    expect(
      { status: result.status, stderr: result.stderr },
      `office_dump.py failed:\n${result.stdout}\n${result.stderr}`,
    ).toMatchObject({ status: 0, stderr: '' });
    return result.stdout;
  }

  it('pulls the text out of the malformed-docx fixture instead of a ParseError', () => {
    const out = run(join(fixtureDir, 'sample.docx'));
    expect(out).not.toContain('ERROR');
    // The lenient path is allowed, but it has to say it took it.
    expect(out).toContain('LENIENT');
    for (const text of ['Quarterly Report', 'Revenue grew.', 'Region', 'Sales', 'North', '12']) {
      expect(out).toContain(text);
    }
  });

  it('lists the sheets the xlsx fixture declares, without a default namespace', () => {
    const out = run(join(fixtureDir, 'sample.xlsx'));
    expect(out).not.toContain('ERROR');
    expect(out).toContain('SHEETS: Sales, Costs, Forecast');
    expect(out).toContain("'Item'");
    expect(out).toContain("'Widget'");
  });

  it('reads the pptx fixture whose prefixes are never declared', () => {
    const out = run(join(fixtureDir, 'sample.pptx'));
    expect(out).not.toContain('ERROR');
    expect(out).toContain('LENIENT');
    for (const text of ["'Plan'", "'Ship Friday'", "'Earlier slide in presentation'"]) {
      expect(out).toContain(text);
    }
  });

  it('still reads a well-formed docx on the strict path, with runs and codepoints', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'forge-office-dump-'));
    try {
      const docx = join(tempDir, 'real.docx');
      // A minimal but genuinely well-formed WordprocessingML part, which is what
      // `export_document` produces; the strict path must stay the strict path.
      const xml =
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        '<w:body>' +
        '<w:p><w:r><w:t>Quarterly Report</w:t></w:r></w:p>' +
        '<w:p><w:r><w:t>Revenue grew</w:t></w:r><w:r><w:t> this year</w:t></w:r></w:p>' +
        '</w:body></w:document>';
      const pack = spawnSync(
        python as string,
        [
          '-c',
          'import sys,zipfile;zipfile.ZipFile(sys.argv[1],"w").writestr("word/document.xml",open(sys.argv[2],"rb").read())',
          docx,
          (() => {
            const source = join(tempDir, 'document.xml');
            writeFileSync(source, xml, 'utf8');
            return source;
          })(),
        ],
        { encoding: 'utf8' },
      );
      expect(pack.status, pack.stderr).toBe(0);
      const out = run(docx);
      expect(out).not.toContain('ERROR');
      expect(out, 'a well-formed part must not need the lenient path').not.toContain('LENIENT');
      expect(out).toContain("PARA 0 runs=1 'Quarterly Report'");
      expect(out).toContain("PARA 1 runs=2 'Revenue grew this year'");
      expect(out).toContain("as runs: ['Revenue grew', ' this year']");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
