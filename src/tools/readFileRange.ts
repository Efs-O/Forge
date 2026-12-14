/**
 * Reading ONE range of ONE file for `read_file`: the on-disk read itself — the
 * binary refusal, document page selection, line slicing and numbering.
 * `readFileTool.ts` owns the tool around it: the schema and the secret
 * approval hook.
 */
import * as fs from 'fs';
import { mimeFromHeader } from './imageTool';
import { MAX_DOCUMENT_READ_CHARS } from './resultCap';
import { describeReadFilePathMiss } from './pathErrorHint';
import {
  isSupportedDocument,
  LEGACY_OFFICE_EXTENSIONS,
  readDocument,
  type PdfPageRange,
} from '../documents/index';
import { refuseOversize } from './readFileGuards';
import { resolveWorkspacePath } from '../util/WorkspacePaths';

/** How much of a file to sniff for NUL bytes before calling it binary. */
const BINARY_SNIFF_BYTES = 8000;

/**
 * Extensions whose file is text even when it carries a stray NUL. A NUL in a
 * source file is damage a bad write left behind, not proof the file is binary,
 * and a tool that refuses to read the file cannot help fix it.
 */
const TEXT_SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.jsonc',
  '.md',
  '.mdx',
  '.txt',
  '.csv',
  '.yml',
  '.yaml',
  '.toml',
  '.xml',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.less',
  '.py',
  '.rb',
  '.rs',
  '.go',
  '.java',
  '.kt',
  '.kts',
  '.swift',
  '.c',
  '.h',
  '.cc',
  '.cpp',
  '.hpp',
  '.cs',
  '.php',
  '.pl',
  '.sh',
  '.bash',
  '.ps1',
  '.bat',
  '.cmd',
  '.sql',
  '.ini',
  '.cfg',
  '.conf',
  '.env',
  '.vue',
  '.svelte',
  '.astro',
  '.proto',
  '.gradle',
]);

/** Decodes UTF-8 and throws on anything that is not valid UTF-8. */
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });

/** Is `bytes` valid UTF-8 once its NUL bytes are taken out? */
function decodesAsUtf8ApartFromNul(bytes: Buffer): boolean {
  const withoutNul = new Uint8Array(bytes.length);
  let at = 0;
  for (const byte of bytes) if (byte !== 0) withoutNul[at++] = byte;
  try {
    STRICT_UTF8.decode(withoutNul.subarray(0, at));
    return true;
  } catch {
    return false;
  }
}

/**
 * The text of a file that holds NUL bytes, with each one shown as the two
 * characters `\0`, plus the note that says why the shown text cannot be edited
 * by text match. Undefined when the file holds none.
 */
function nulShownText(bytes: Buffer): { content: string; note: string } | undefined {
  let count = 0;
  for (let at = bytes.indexOf(0); at !== -1; at = bytes.indexOf(0, at + 1)) count += 1;
  if (count === 0) return undefined;
  const content = bytes.toString('utf8').split('\u0000').join('\\0');
  const lines = content.split('\n');
  const lineNumbers: number[] = [];
  for (let index = 0; index < lines.length; index++) {
    if ((lines[index] ?? '').includes('\\0')) lineNumbers.push(index + 1);
  }
  const shown = lineNumbers.slice(0, 10).join(', ');
  const list = lineNumbers.length > 10 ? `${shown}, …` : shown;
  return {
    content,
    note:
      `Note: this file holds ${count} NUL byte(s), shown as \\0, on line(s) ${list}. ` +
      'Those lines cannot be edited by text match, because \\0 here is not the byte in ' +
      'the file: to change them, rewrite the whole file with write_file and leave the ' +
      'NULs out (in a source file they are damage, not content); never write the two ' +
      'characters \\0 in their place.',
  };
}

/**
 * Binary files have no business being decoded as UTF-8 and fed to a model — a
 * 1.3 MB PNG became ~1.3 M characters of replacement glyphs and exhausted a
 * one-slot context in a single tool result. Refuse, and for an image name the
 * tool that does handle it rather than leaving the model to find a workaround.
 * A file with a text extension that decodes as UTF-8 apart from its NULs is not
 * binary: it is a source file with damage in it, and it gets read.
 */
function binaryRefusal(bytes: Buffer, requestedPath: string, extension: string): string | null {
  const imageMime = mimeFromHeader(bytes);
  if (imageMime) {
    return (
      `read_file: ${requestedPath} is an image (${imageMime}), not text. Use view_image to look at it; ` +
      'view_image itself says so if the active model has no vision.'
    );
  }
  if (!bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return null;
  if (TEXT_SOURCE_EXTENSIONS.has(extension) && decodesAsUtf8ApartFromNul(bytes)) return null;
  return `read_file: ${requestedPath} appears to be a binary file, not text. Refusing to decode it as UTF-8.`;
}

/** Parse the `pages` argument before the read, so the reader can act on it. */
function parsePageRange(pages: string): PdfPageRange {
  const trimmed = pages.trim();
  const match = trimmed.match(/^(\d+)(?:-(\d+))?$/);
  const first = match ? Number(match[1]) : Number.NaN;
  const last = match?.[2] ? Number(match[2]) : first;
  if (!match || !Number.isInteger(first) || first < 1 || !Number.isInteger(last) || last < first) {
    // F-05: the old wording said "sheet range" and still refused a sheet *name*,
    // which is the first thing an agent tries after reading `--- sheet Sales ---`
    // out of the previous call. Two different mistakes reach this line, so name
    // the one that happened: a value that is not numbers at all, and numbers that
    // do not make an increasing 1-based range ("0", "4-2").
    throw new Error(
      match
        ? `read_file: pages must be 1-based and increasing, first ≤ last, such as "2" or ` +
            `"2-4" (got ${JSON.stringify(pages)}).`
        : `read_file: pages must be 1-based numbers such as "2" or "2-4"; a page, slide or ` +
            `sheet name is not accepted (got ${JSON.stringify(pages)}). For a sheet, count its ` +
            `"--- sheet … ---" header from the top of the previous result and send that number.`,
    );
  }
  return { first, last };
}

/**
 * The text of a document read, sliced to the requested pages when the reader
 * does not do that itself.
 */
async function documentContent(
  filePath: string,
  extension: string,
  pages: string | undefined,
  bytes: Buffer,
  abortSignal: AbortSignal | undefined,
  readDoc: typeof readDocument,
): Promise<string> {
  if (pages && extension === '.docx')
    throw new Error('read_file: pages applies to PDF pages, PPTX slides, and XLSX sheets only.');
  const selection = pages === undefined ? undefined : parsePageRange(pages);
  // A PDF read for pages 2-3 now parses those two pages instead of the whole
  // document; a PDF read with no range stops at MAX_DOCUMENT_READ_CHARS — the
  // cap minus room for the header this tool prepends — and names the pages it
  // did not read. The Office readers ignore this and are sliced below.
  let content = await readDoc(filePath, bytes, abortSignal, {
    ...(selection ? { pages: selection } : { maxTextChars: MAX_DOCUMENT_READ_CHARS }),
  });
  if (selection && extension !== '.pdf') {
    const blocks = content.split(/(?=^--- (?:page|slide|sheet) .+ ---$)/m);
    if (selection.last > blocks.length)
      throw new Error(
        `read_file: pages ${selection.first}-${selection.last} is outside this document's 1-${blocks.length} range.`,
      );
    const selected = blocks.slice(selection.first - 1, selection.last);
    const omitted = blocks.length - selected.length;
    content = selected.join('').trim();
    if (omitted > 0) content += `\n${omitted} more pages/sheets/slides`;
  }
  return content;
}

/**
 * The text of a non-document read, plus the note a file that holds NUL bytes
 * comes back with (empty when it holds none).
 */
function textContent(
  rawPath: string,
  extension: string,
  bytes: Buffer,
): { content: string; nulNote: string } {
  const refusal = binaryRefusal(bytes, rawPath, extension);
  if (refusal) throw new Error(refusal);
  // A text file that holds NULs is read with each one shown as `\0`, and the
  // note that says the shown text is not the bytes on disk.
  const nulShown = nulShownText(bytes);
  return nulShown === undefined
    ? { content: bytes.toString('utf8'), nulNote: '' }
    : { content: nulShown.content, nulNote: nulShown.note };
}

/**
 * One file, one range, exactly the text a single `read_file` call returns:
 * always line-numbered, in the format `apply_line_edits` and a review cite.
 * `startLine` is the 1-based first line, `endLine` the 1-based last one; a
 * `limit` becomes `startLine + limit - 1` before it gets here.
 */
export async function readRange(
  rawPath: string,
  startLine: number | undefined,
  endLine: number | undefined,
  pages: string | undefined,
  abortSignal: AbortSignal | undefined,
  maxTextFileBytes: number | undefined,
  readDoc: typeof readDocument,
): Promise<string> {
  const filePath = resolveWorkspacePath(rawPath);
  const extension = filePath.slice(filePath.lastIndexOf('.')).toLowerCase();
  const isDocument = isSupportedDocument(filePath) || LEGACY_OFFICE_EXTENSIONS.has(extension);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    throw new Error(await describeReadFilePathMiss(rawPath, err));
  }
  refuseOversize(rawPath, stat.size, extension, maxTextFileBytes);
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(filePath);
  } catch (err) {
    throw new Error(await describeReadFilePathMiss(rawPath, err));
  }
  let content: string;
  let nulNote = '';
  if (isDocument) {
    content = await documentContent(filePath, extension, pages, bytes, abortSignal, readDoc);
  } else {
    if (pages)
      throw new Error('read_file: pages is available for PDF, PPTX, and XLSX documents only.');
    const read = textContent(rawPath, extension, bytes);
    content = read.content;
    nulNote = read.nulNote;
  }

  // A final newline ends the last line; it does not start another. Counting
  // the empty tail showed a phantom line 501 on a 500-line file, which is
  // exactly the off-by-one that sent Qwen splitting files ESLint accepted.
  const lines = content.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const start = Math.max(1, startLine ?? 1);
  const end = Math.min(lines.length, endLine ?? lines.length);
  if (start > lines.length) {
    // Prevention, not recovery: a resumed chunk read that runs past the end is the corpus's
    // biggest burner, and the refusal cost a whole round to learn the one fact — the file's
    // length. The note states it and the call succeeds. A positive `limit` cannot invert a
    // range, so no other bad range is left to refuse here.
    return (
      `read_file: the file has ${lines.length} line(s), so there is nothing to read from line ` +
      `${start} on. You have reached the end.`
    );
  }
  const selected = lines.slice(start - 1, end);
  // `apply_line_edits` wants 1-based line numbers, but the only way to read
  // a file gave none — so the model counted them itself and got it wrong:
  // 14 of its 19 calls failed on stale or miscounted `expected_lines`.
  const width = String(end).length;
  // No space after the "|". A separator of "| " is NOT reversible: the
  // model cannot tell the separator's space from the line's first column,
  // so every old_string composed from a numbered read carries one extra
  // leading space and edit_file refuses text that was quoted perfectly.
  // That is what stalled the config.yaml session — six edit
  // attempts, all off by exactly one space, against a YAML file where
  // indentation is load-bearing. The number is right-padded instead, so
  // the "|" column still lines up and the character after it is column 1.
  const numbered = selected
    .map((line, index) => `${String(start + index).padStart(width, ' ')}|${line}`)
    .join('\n');
  return nulNote === '' ? numbered : `${numbered}\n${nulNote}`;
}
