import { readFileSync } from 'fs';
import { deflateRawSync } from 'zlib';
import { describe, expect, it } from 'vitest';
import { readDocument } from '../../src/documents/index';
import { sheetRowCells } from '../../src/documents/xlsx';

const fixture = (name: string) =>
  readFileSync(new URL(`../fixtures/documents/${name}`, import.meta.url));

describe('document readers', () => {
  it('reads PDF text with per-page markers and identifies scanned pages', async () => {
    expect(await readDocument('sample.pdf', fixture('sample.pdf'))).toContain(
      '--- page 1 ---\nPDF sample text',
    );
    expect(await readDocument('scanned.pdf', fixture('scanned.pdf'))).toContain(
      'view_image and pages: "1"',
    );
  });

  // The committed two-page fixture `scripts/documents-bundle-smoke.mjs` reads
  // from a bundle (F-01). Pinned here too, so a fixture generator that stops
  // writing the second page fails a unit test, not only the build gate.
  it('reads both pages of the two-page PDF fixture', async () => {
    expect(await readDocument('two-page.pdf', fixture('two-page.pdf'))).toBe(
      '--- page 1 ---\nFirst page text\n--- page 2 ---\nSecond page text',
    );
  });

  it('reads Word headings, paragraphs and tables', async () => {
    const result = await readDocument('sample.docx', fixture('sample.docx'));
    expect(result).toContain('# Quarterly Report');
    expect(result).toContain('Revenue grew.');
    expect(result).toContain('| Region | Sales |');
    // L2-c: the fixture's second table cell used to leave its <w:p> unclosed, so
    // this cell read empty; the repaired fixture reads 12.
    expect(result).toContain('| North | 12 |');
  });

  it('preserves paragraph, table, paragraph body order in Word documents', async () => {
    const result = await readDocument('ordered.docx', fixture('ordered.docx'));
    expect(result.indexOf('Before the table')).toBeLessThan(result.indexOf('| Cell |'));
    expect(result.indexOf('| Cell |')).toBeLessThan(result.indexOf('After the table'));
  });

  it('reads Excel shared strings, sheet refs and formula values', async () => {
    const result = await readDocument('sample.xlsx', fixture('sample.xlsx'));
    expect(result).toContain('--- sheet Sales ---');
    expect(result).toContain('--- sheet Forecast ---');
    expect(result).toContain('| Sales!A2 | Widget |');
    expect(result).toContain('| Sales!B2 | =2+3 [5] |');
  });

  it('reads PowerPoint slide text and speaker notes', async () => {
    const result = await readDocument('sample.pptx', fixture('sample.pptx'));
    expect(result).toContain('--- slide 1 ---\n# Earlier slide in presentation');
    expect(result).toContain('--- slide 2 ---\n# Plan');
    expect(result).toContain('Ship Friday');
    expect(result).toContain('Speaker notes: Speaker note');
  });

  it('refuses old formats and hostile or malformed Office archives', async () => {
    await expect(readDocument('legacy.doc', fixture('legacy.doc'))).rejects.toThrow('Save');
    await expect(readDocument('encrypted.docx', fixture('encrypted.docx'))).rejects.toThrow(
      'encrypted',
    );
    await expect(readDocument('zip-bomb.docx', fixture('zip-bomb.docx'))).rejects.toThrow('100:1');
    await expect(readDocument('malformed.docx', fixture('malformed.docx'))).rejects.toThrow(
      'central directory',
    );
    await expect(readDocument('encrypted.pdf', fixture('encrypted.pdf'))).rejects.toThrow(
      'encrypted',
    );
  });

  it('honours an aborted signal before parsing', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      readDocument('sample.docx', fixture('sample.docx'), controller.signal),
    ).rejects.toThrow('cancelled');
  });

  // Both archives below are valid up to the byte they break, so the refusal has
  // to name the structure. Reading an offset the archive promised without
  // checking it bought Node's own out-of-bounds RangeError, which said nothing
  // about the file and nothing about what to do next.
  it('refuses a central directory cut mid-entry by name, not with a buffer RangeError', async () => {
    const error = await readDocument('cut-central.docx', fixture('cut-central.docx')).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(RangeError);
    expect((error as Error).message).toMatch(/ZIP central directory: truncated entry 1\./);
  });

  it('refuses a local header promised past the end of the file, naming the part', async () => {
    const error = await readDocument('past-offset.docx', fixture('past-offset.docx')).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(RangeError);
    expect((error as Error).message).toMatch(
      /ZIP part "word\/document\.xml": local header is past the end of the file\./,
    );
  });
});

describe('xlsx cell parsing', () => {
  it('skips a self-closing cell instead of pairing it with the next one', () => {
    // An empty formatted cell, which is how Excel and LibreOffice write one. The
    // old pattern let its `/` sit inside the attribute group, so `A2` swallowed
    // `B2`'s body and the sheet lost the value 7 without saying so.
    expect(sheetRowCells('<row r="2"><c r="A2" s="1"/><c r="B2" t="s"><v>7</v></c></row>')).toEqual(
      [{ attributes: ' r="B2" t="s"', body: '<v>7</v>' }],
    );
  });

  it('returns the ordinary cells of a row, in order', () => {
    expect(
      sheetRowCells('<row r="3"><c r="A1" t="s"><v>1</v></c><c r="B1"><v>2</v></c></row>'),
    ).toEqual([
      { attributes: ' r="A1" t="s"', body: '<v>1</v>' },
      { attributes: ' r="B1"', body: '<v>2</v>' },
    ]);
  });
});

function crc32(bytes: Buffer): number {
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ -1) >>> 0;
}

/**
 * A one-entry `.docx` zip carrying the given document body, built in the test so
 * the table pins below need no new fixture file. Mirrors the zip layout of
 * `test/fixtures/documents/generate-fixtures.mjs`.
 */
function singlePartDocx(bodyXml: string): Buffer {
  const name = Buffer.from('word/document.xml');
  const raw = Buffer.from(`<w:document xmlns:w="x"><w:body>${bodyXml}</w:body></w:document>`);
  const compressed = deflateRawSync(raw);
  const crc = crc32(raw);
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(name.length, 26);
  name.copy(local, 30);
  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(raw.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42);
  name.copy(central, 46);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length + compressed.length, 16);
  return Buffer.concat([local, compressed, central, end]);
}

const cell = (text: string): string => `<w:tc><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
const row = (...texts: string[]): string => `<w:tr>${texts.map(cell).join('')}</w:tr>`;

describe('docx tables render as valid markdown (F-24)', () => {
  it('emits exactly one separator, after the header, sized from the header row', async () => {
    // Ragged rows: Word allows a different cell count per row (gridSpan). The
    // separator is sized from the header row, and no `| --- |` may follow a
    // non-header row — the old code emitted one after every row.
    const result = await readDocument(
      'ragged.docx',
      singlePartDocx(
        `<w:tbl>${row('Region', 'Sales', 'Notes')}${row('North', '12')}${row('South', '7', 'x', 'y')}</w:tbl>`,
      ),
    );
    expect(result.split('\n')).toEqual([
      '| Region | Sales | Notes |',
      '| --- | --- | --- |',
      '| North | 12 |',
      '| South | 7 | x | y |',
    ]);
    // The output parses as a single markdown table: every line is a pipe row,
    // and the only separator sits directly under the header.
    const lines = result.split('\n');
    expect(lines.every((line) => line.startsWith('|'))).toBe(true);
    expect(lines.filter((line) => /^\|( --- \|)+$/.test(line))).toEqual(['| --- | --- | --- |']);
  });

  it('gives a header-only table exactly one separator', async () => {
    const result = await readDocument(
      'header-only.docx',
      singlePartDocx(`<w:tbl>${row('Only')}</w:tbl>`),
    );
    expect(result.split('\n')).toEqual(['| Only |', '| --- |']);
  });
});
