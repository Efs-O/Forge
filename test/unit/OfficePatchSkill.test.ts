/**
 * The shipped `office_patch.py` must never write through a lenient parse (F-20).
 * The dumper may read malformed XML leniently — namespaces stripped, or a regex
 * scan — but writing that back produces a .docx Word cannot open, silently. Both
 * scripts share the dumper's detector (`office_dump.parse_part`), so for the same
 * bytes the patcher refuses with one actionable line, writes no output file,
 * exits non-zero and prints no traceback. The pinned acceptance runs the real
 * script against the malformed fixture.
 */
import { spawnSync } from 'child_process';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

const fixtureDir = fileURLToPath(new URL('../fixtures/documents', import.meta.url));
const script = fileURLToPath(
  new URL('../../resources/skills/office-files/scripts/office_patch.py', import.meta.url),
);

function pythonAvailable(): string | undefined {
  for (const command of ['python3', 'python']) {
    const probe = spawnSync(command, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0) return command;
  }
  return undefined;
}

const python = pythonAvailable();
if (!python) process.stdout.write('SKIP OfficePatchSkill: no python on this runner\n');

/** What the script answers with `encoding: 'utf8'`, spelled out so the
 * overload union of `ReturnType<typeof spawnSync>` stays out of the tests. */
interface ScriptResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runPatch(docx: string, ...args: string[]): ScriptResult {
  return spawnSync(python as string, [script, docx, ...args], {
    encoding: 'utf8',
    maxBuffer: 8 << 20,
  }) as ScriptResult;
}

const dumpScript = fileURLToPath(
  new URL('../../resources/skills/office-files/scripts/office_dump.py', import.meta.url),
);

function runDump(docx: string): string {
  const result = spawnSync(python as string, [dumpScript, docx], {
    encoding: 'utf8',
    maxBuffer: 8 << 20,
  }) as ScriptResult;
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

/** Pack one XML part into a real .docx, the way OfficeDumpSkill.test.ts does. */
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

function documentXmlOf(docx: string): string {
  const out = spawnSync(
    python as string,
    [
      '-c',
      'import sys,zipfile;sys.stdout.buffer.write(zipfile.ZipFile(sys.argv[1]).read("word/document.xml"))',
      docx,
    ],
    { encoding: 'buffer', maxBuffer: 8 << 20 },
  );
  expect(out.status, String(out.stderr)).toBe(0);
  return (out.stdout as Buffer).toString('utf8');
}

describe.skipIf(!python)('the office-files patcher refuses a lenient parse (F-20)', () => {
  it('refuses the malformed fixture: no output written, one line, non-zero exit, no traceback', () => {
    // The shipped fixture is truncated at the zip level ("PK\x03\x04truncated"),
    // so the patcher must refuse it before any write — the pinned F-20 acceptance.
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-patch-'));
    try {
      const docx = join(dir, 'bad.docx');
      copyFileSync(join(fixtureDir, 'malformed.docx'), docx);
      const before = readFileSync(docx);
      const result = runPatch(docx, '--replace', 'Quarterly', 'Quarterly!');
      const text = result.stdout + '\n' + result.stderr;
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('FAILED');
      expect(text).not.toContain('Traceback');
      expect(result.stderr).toBe('');
      // No output file: the original bytes are untouched and no temp file lingered.
      expect(readFileSync(docx)).toEqual(before);
      expect(readdirSync(dir).filter((f) => f.endsWith('.docx'))).toEqual(['bad.docx']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a document.xml with a mismatched tag, naming the reason in one line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-patch-'));
    try {
      // Well-formed zip, malformed XML: `w:r` is closed by `w:p`, so no parse
      // of the part succeeds and the patcher must refuse rather than write.
      const docx = packDocx(
        dir,
        'mismatch.docx',
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
          '<w:body><w:p><w:r><w:t>Quarterly Report</w:p></w:r></w:body></w:document>',
      );
      const before = readFileSync(docx);
      const result = runPatch(docx, '--replace', 'Quarterly', 'Quarterly!');
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('not well-formed XML');
      expect(result.stdout).toContain('mismatched tag');
      expect(result.stdout + result.stderr).not.toContain('Traceback');
      expect(readFileSync(docx)).toEqual(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a part whose namespaces are not usable, naming the fallback the dumper would take', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-patch-'));
    try {
      // `w:` prefixes with no declaration: the strict parse fails and the dumper
      // reads it by local name; the patcher must refuse the same bytes.
      const docx = packDocx(
        dir,
        'prefixes.docx',
        '<w:document><w:body><w:p><w:r><w:t>Meeting notes</w:t></w:r></w:p></w:body></w:document>',
      );
      const before = readFileSync(docx);
      const result = runPatch(docx, '--replace', 'Meeting', 'Meeting!');
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('not well-formed XML');
      expect(result.stdout).toContain('namespaces were not usable');
      expect(result.stdout + result.stderr).not.toContain('Traceback');
      expect(readFileSync(docx)).toEqual(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still patches a well-formed part and writes the replacement back', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-patch-'));
    try {
      const docx = packDocx(
        dir,
        'real.docx',
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
          '<w:body><w:p><w:r><w:t>Revenue grew</w:t></w:r></w:p></w:body></w:document>',
      );
      const result = runPatch(docx, '--replace', 'Revenue grew', 'Revenue grew fast');
      expect({ status: result.status, stderr: result.stderr }, result.stdout).toMatchObject({
        status: 0,
        stderr: '',
      });
      expect(result.stdout).toContain('paragraphs changed: 1');
      expect(result.stdout).toContain('written:');
      expect(documentXmlOf(docx)).toContain('Revenue grew fast');
      expect(documentXmlOf(docx)).toContain('xmlns:w=');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * R2 (2026-12-18, mt-tester run 5): the patcher walked `root.iter` on Word's real
 * namespace URI while the dumper read by local name, so a document whose `w:`
 * prefix is bound to another URI — like the fixtures before their namespace fix —
 * dumped fine and patched nothing: `paragraphs changed: 0`, exit 1, blaming
 * look-alike letters on a document that had paragraphs all along. Both scripts
 * now read paragraphs and runs by local name; every write stays on the element's
 * own namespace.
 */
describe.skipIf(!python)('the office-files patcher finds paragraphs by local name', () => {
  it('patches the shipped sample.docx and leaves the source fixture alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-patch-'));
    try {
      const source = join(fixtureDir, 'sample.docx');
      const before = readFileSync(source);
      const docx = join(dir, 'sample.docx');
      copyFileSync(source, docx);
      const result = runPatch(docx, '--replace', 'Revenue grew.', 'Revenue grew (patched r5).');
      expect({ status: result.status, stderr: result.stderr }, result.stdout).toMatchObject({
        status: 0,
        stderr: '',
      });
      expect(result.stdout).toContain('paragraphs changed: 1');
      expect(result.stdout).toContain('written:');
      const dump = runDump(docx);
      expect(dump).toContain('Revenue grew (patched r5).');
      // The patch rewrote one paragraph only: the rest of the document survived.
      expect(dump).toContain('Quarterly Report');
      expect(dump).toContain('North');
      // The patch ran on the copy; the shipped fixture's bytes are untouched.
      expect(readFileSync(source)).toEqual(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('patches a document whose w: prefix is bound to another namespace', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-patch-'));
    try {
      const docx = packDocx(
        dir,
        'custom-ns.docx',
        '<w:document xmlns:w="http://example.com/other-word-ns">' +
          '<w:body><w:p><w:r><w:t>Revenue grew.</w:t></w:r></w:p></w:body></w:document>',
      );
      const result = runPatch(docx, '--replace', 'Revenue grew.', 'Revenue grew (patched).');
      expect({ status: result.status, stderr: result.stderr }, result.stdout).toMatchObject({
        status: 0,
        stderr: '',
      });
      expect(result.stdout).toContain('paragraphs changed: 1');
      const xml = documentXmlOf(docx);
      expect(xml).toContain('Revenue grew (patched)');
      // The write kept the element's own namespace and its declared prefix.
      expect(xml).toContain('xmlns:w="http://example.com/other-word-ns"');
      expect(xml).not.toContain('ns0:');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names the empty document when nothing matched because there are no Word paragraphs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-patch-'));
    try {
      const docx = packDocx(
        dir,
        'no-paragraphs.docx',
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
          '<w:body><w:tbl><w:tr><w:tc/></w:tr></w:tbl></w:body></w:document>',
      );
      const before = readFileSync(docx);
      const result = runPatch(docx, '--replace', 'Revenue', 'Revenue!');
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('paragraphs changed: 0');
      expect(result.stdout).toContain('no Word paragraphs');
      expect(result.stdout).not.toContain('look-alike');
      expect(readFileSync(docx)).toEqual(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the look-alike hint when the document has paragraphs but none matched', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-patch-'));
    try {
      const docx = packDocx(
        dir,
        'no-match.docx',
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
          '<w:body><w:p><w:r><w:t>Meeting notes</w:t></w:r></w:p></w:body></w:document>',
      );
      const result = runPatch(docx, '--replace', 'Quarterly', 'Quarterly!');
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('paragraphs changed: 0');
      expect(result.stdout).toContain('look-alike');
      expect(result.stdout).not.toContain('no Word paragraphs');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
