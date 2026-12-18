/**
 * L2-c (2026-12-18): every Office fixture that claims to be a readable container
 * must also carry well-formed XML in every one of its parts. The shipped reader
 * (`src/documents/zipXml.ts`) is deliberately lenient — regex scans, no parser —
 * so a mismatched tag or an unbound namespace prefix slipped through it for
 * months while the strict readers (office_dump.py, Word itself) refused the file.
 * This test opens each fixture with the shipped reader and parses every
 * `.xml`/`.rels` part with Python's Expat parser, a real strict XML parser.
 */
import { spawnSync } from 'child_process';
import { readFileSync, readdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { unzipTextParts } from '../../src/documents/zipXml';

const fixtureDir = fileURLToPath(new URL('../fixtures/documents', import.meta.url));

/** The fixtures that are deliberately not readable containers, each with its
 * one-line reason. `Documents.test.ts` pins the refusal each one earns from
 * `readDocument`; the reason here says why it is outside the strict read. */
const EXCLUDED: Record<string, string> = {
  'malformed.docx': 'a truncated local header only — not a zip to open',
  'zip-bomb.docx':
    'the 100:1 ratio refusal fires before any part is read; its one part is 3,000 unclosed <x> tags',
  'encrypted.docx': 'every part carries the encryption flag; there is no plaintext XML to parse',
  'cut-central.docx': 'the central directory is cut 22 bytes into a 46-byte entry header',
  'past-offset.docx': 'the one entry promises a local header 500 bytes past the end of the file',
};

function pythonAvailable(): string | undefined {
  for (const command of ['python3', 'python']) {
    const probe = spawnSync(command, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0) return command;
  }
  return undefined;
}

const python = pythonAvailable();
if (!python) process.stdout.write('SKIP DocumentsFixturesXml: no python on this runner\n');

/** The strict read, in Python: `ET.fromstring` is Expat, and the fixtures carry
 * no XML declaration, so parsing the decoded text is the strict parse. */
const PY_STRICT_PARSE = [
  'import sys, json',
  'from xml.etree import ElementTree as ET',
  'def check(name, text):',
  '    try:',
  '        ET.fromstring(text)',
  '        return {"name": name, "error": None}',
  '    except ET.ParseError as exc:',
  '        return {"name": name, "error": str(exc)}',
  'payload = json.load(sys.stdin)',
  'print(json.dumps([',
  '    {"file": e["file"], "parts": [check(n, t) for n, t in e["parts"]]}',
  '    for e in payload',
  ']))',
].join('\n');

interface StrictPartResult {
  name: string;
  error: string | null;
}
interface StrictFileResult {
  file: string;
  parts: StrictPartResult[];
}

describe.skipIf(!python)('the Office fixtures parse strictly (L2-c)', () => {
  it('parses every .xml/.rels part of every non-excluded fixture', () => {
    const names = readdirSync(fixtureDir)
      .filter((name) => /\.(?:docx|pptx|xlsx)$/.test(name))
      .sort();
    expect(names.length).toBeGreaterThan(0);
    // The exclusion list must still name files that exist: a renamed fixture
    // would silently drop out of the strict read. Each failure message carries
    // the one-line reason the exclusion exists.
    for (const [excluded, reason] of Object.entries(EXCLUDED)) {
      expect(names, `${excluded} is excluded from the strict read: ${reason}`).toContain(excluded);
    }
    const included = names.filter((name) => !(name in EXCLUDED));
    expect(included.length).toBeGreaterThan(0);
    const payload = included.map((name) => {
      // The shipped reader must open the archive too, so a fixture that only
      // Python can read fails here as well.
      const parts = unzipTextParts(readFileSync(join(fixtureDir, name)), (part) =>
        /\.(?:xml|rels)$/.test(part),
      );
      expect(parts.size, `${name}: the reader found no XML parts`).toBeGreaterThan(0);
      return {
        file: name,
        parts: [...parts.entries()].map(([partName, text]) => [partName, text]),
      };
    });
    const run = spawnSync(python as string, ['-c', PY_STRICT_PARSE], {
      encoding: 'utf8',
      input: JSON.stringify(payload),
      maxBuffer: 8 << 20,
    });
    expect({ status: run.status, stderr: run.stderr }, run.stdout).toMatchObject({
      status: 0,
      stderr: '',
    });
    const results = JSON.parse(run.stdout) as StrictFileResult[];
    expect(results.map((result) => result.file)).toEqual(included);
    for (const file of results) {
      for (const part of file.parts) {
        expect(part.error, `${file.file}: part ${part.name} is not well-formed XML`).toBeNull();
      }
    }
  });
});
