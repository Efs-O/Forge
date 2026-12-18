/**
 * The shipped `office-files` dumper and the shipped `read_file` reader must agree
 * on the same bytes (F-06). The fixtures used to be malformed — a mismatched tag
 * in `sample.docx`, undeclared `p:`/`a:` prefixes in `sample.pptx` — so the
 * dumper answered `ParseError('mismatched tag')`, `ParseError('unbound prefix')`
 * and zero sheets while `read_file` read them without complaint. L2-c
 * (2026-12-18) repaired the fixtures, so the strict path is what they exercise
 * now and the malformed cases pack their own broken bytes. These cases run the
 * real script against the real fixtures.
 *
 * GitHub's runner images ship Python 3, so this runs in CI; it skips, and says
 * so, only on a machine that has no Python at all.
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

  /** Pack one XML part into a real .docx with python's zipfile, so each case is bytes. */
  function packDocx(tempDir: string, name: string, xml: string): string {
    const docx = join(tempDir, name);
    const source = join(tempDir, `${name}.xml`);
    writeFileSync(source, xml, 'utf8');
    const pack = spawnSync(
      python as string,
      [
        '-c',
        'import sys,zipfile;zipfile.ZipFile(sys.argv[1],"w").writestr("word/document.xml",open(sys.argv[2],"rb").read())',
        docx,
        source,
      ],
      { encoding: 'utf8' },
    );
    expect(pack.status, pack.stderr).toBe(0);
    return docx;
  }

  it('pulls the text out of a malformed docx instead of a ParseError', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'forge-office-dump-'));
    try {
      // The old sample.docx carried this exact mismatched tag — the second
      // table cell's <w:p> never closed. The fixture itself is repaired now
      // (L2-c), so the malformed case packs the markup it used to be.
      const docx = packDocx(
        tempDir,
        'malformed.docx',
        '<w:document xmlns:w="x"><w:body>' +
          '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quarterly Report</w:t></w:r></w:p>' +
          '<w:p><w:r><w:t>Revenue grew.</w:t></w:r></w:p>' +
          '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Region</w:t></w:r></w:p></w:tc>' +
          '<w:tc><w:p><w:r><w:t>Sales</w:t></w:r></w:p></w:tc></w:tr>' +
          '<w:tr><w:tc><w:p><w:r><w:t>North</w:t></w:r></w:p></w:tc>' +
          '<w:tc><w:p><w:r><w:t>12</w:t></w:r></w:tc></w:tr></w:tbl>' +
          '</w:body></w:document>',
      );
      const out = run(docx);
      expect(out).not.toContain('ERROR');
      // The lenient path is allowed, but it has to say it took it.
      expect(out).toContain('LENIENT');
      for (const text of ['Quarterly Report', 'Revenue grew.', 'Region', 'Sales', 'North', '12']) {
        expect(out).toContain(text);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('reads the repaired sample.docx on the strict path, with its table cell read', () => {
    // L2-c: the fixture's second table cell used to leave its <w:p> unclosed, so
    // a strict reader refused the whole part. It must now parse strictly, and
    // the lenient path must no longer be needed.
    const out = run(join(fixtureDir, 'sample.docx'));
    expect(out).not.toContain('ERROR');
    expect(out).not.toContain('LENIENT');
    expect(out).toContain("PARA 0 runs=1 'Quarterly Report'");
    expect(out).toContain("'North'");
    expect(out).toContain("'12'");
  });

  it('lists the sheets the xlsx fixture declares, without a default namespace', () => {
    const out = run(join(fixtureDir, 'sample.xlsx'));
    expect(out).not.toContain('ERROR');
    expect(out).toContain('SHEETS: Sales, Costs, Forecast');
    expect(out).toContain("'Item'");
    expect(out).toContain("'Widget'");
  });

  it('reads the pptx fixture on the strict path now that its prefixes are declared', () => {
    // L2-c: the slides used to carry undeclared p:/a: prefixes and needed the
    // lenient path; the fixture declares them now, so strict must stay strict.
    const out = run(join(fixtureDir, 'sample.pptx'));
    expect(out).not.toContain('ERROR');
    expect(out).not.toContain('LENIENT');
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

  it('leaves colons in the text alone while it strips namespace prefixes', () => {
    // The prefix strip used to run over the whole part, so a lenient read turned
    // " 10:30" into " 30" and " ID:7" into " 7": text that looked normal and was
    // wrong. It now runs inside markup only.
    const tempDir = mkdtempSync(join(tmpdir(), 'forge-office-dump-'));
    try {
      // `w:` prefixes with no declaration, so the strict parse fails and the strip runs.
      const docx = packDocx(
        tempDir,
        'prefixes.docx',
        '<w:document><w:body><w:p><w:r><w:t>Meeting 10:30 and ID:7 and Note:x</w:t></w:r></w:p>' +
          '</w:body></w:document>',
      );
      const out = run(docx);
      expect(out).toContain('LENIENT');
      expect(out).toContain("'Meeting 10:30 and ID:7 and Note:x'");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('decodes entities in the regex fallback, the way zipXml.ts does', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'forge-office-dump-'));
    try {
      // No closing tags at all, so nothing parses and only the regex scan reads it.
      const docx = packDocx(
        tempDir,
        'entities.docx',
        '<w:document xmlns:w="x"><w:body><w:p><w:r><w:t>R&amp;D &#x3A9; cost</w:t></w:r></w:p>',
      );
      const out = run(docx);
      expect(out).toContain('LENIENT');
      expect(out).toContain("'R&D Ω cost'");
      expect(out).not.toContain('&amp;');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
