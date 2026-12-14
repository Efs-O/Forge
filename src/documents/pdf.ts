import * as path from 'path';
import { pathToFileURL } from 'url';
import { logDetachedRejection } from '../util/detachedPromise';
import { withDomMatrix } from './pdfDomMatrix';

interface ExtractedPdfPage {
  page: number;
  text: string;
}

/** A 1-based, inclusive page range. */
export interface PdfPageRange {
  first: number;
  last: number;
}

/** PDF parsing honors the requested page range or character budget; the budget includes the continuation note. */
export interface PdfReadOptions {
  pages?: PdfPageRange;
  maxTextChars?: number;
}

export interface ExtractedPdfDocument {
  /** The pages parsed, in the order the document numbers them. */
  pages: ExtractedPdfPage[];
  /** Every page the document holds, whether or not this parse read it. */
  numPages: number;
  /** Pages this parse did not read: those outside a requested range, or the tail its budget cut. */
  notRead?: PdfPageRange[];
  /** True when `maxTextChars` stopped the parse before the last page it was asked for. */
  stoppedByCap?: boolean;
  /** Body characters retained when the first requested page alone exceeds the budget. */
  cutPage?: { page: number; keptChars: number };
}

/** Reserve enough budget for the longest continuation note so the returned text stays within the requested cap. */
const OMISSION_NOTE_RESERVE_CHARS = 128;
/** How many pages the note suggests reading next, because the model cannot tell how many fit. */
const SUGGESTED_PAGE_WINDOW = 40;

/** The line `readPdf` prints above each page. */
function pageHeader(page: number): string {
  return `--- page ${page} ---`;
}

/** What follows a page's header: its text, or the note that says the page has none. */
function pageBody(page: number, text: string): string {
  return text || `(page ${page} has no text — view it with view_image and pages: "${page}")`;
}

/**
 * One page's whole contribution to the printed result: header, body, and the
 * newline `readPdf` joins pages with is counted by the caller. The character
 * budget counts THIS length, because the budget is the size of the result the
 * model receives, not the sum of the page bodies.
 */
function pagePrinted(page: number, text: string): string {
  return `${pageHeader(page)}\n${pageBody(page, text)}`;
}

/** A page range the document cannot answer; it goes out unwrapped, not as a parse error. */
class PdfPageRangeError extends Error {}

/** The parsed document, typed through pdf.js's own module so this file does not
 *  pin one version's class name. */
type PdfDocument = import('pdfjs-dist/legacy/build/pdf.mjs').PDFDocumentProxy;

/** The pages the caller asked for, checked against what the document holds. */
function checkedRange(options: PdfReadOptions, numPages: number): PdfPageRange {
  const first = options.pages?.first ?? 1;
  const last = options.pages?.last ?? numPages;
  if (first < 1 || last > numPages || last < first) {
    throw new PdfPageRangeError(
      `PDF pages ${first}-${last} are outside this document's 1-${numPages} range.`,
    );
  }
  return { first, last };
}

/** What one pass over the requested pages produced. */
interface PageCollect {
  pages: ExtractedPdfPage[];
  /** The last page this pass actually read; `first - 1` when it read none. */
  parsedLast: number;
  cutPage: { page: number; keptChars: number } | undefined;
  stoppedByCap: boolean;
}

/**
 * Read the requested pages, stopping where the character budget runs out. The
 * budget is the size of the printed result, so a page that would not fit ends
 * the parse and the continuation note directs the next read; only the very first
 * page is ever truncated, so the answer is never empty.
 */
async function collectPages(
  document: PdfDocument,
  first: number,
  last: number,
  bodyBudget: number | undefined,
  abortSignal: AbortSignal | undefined,
): Promise<PageCollect> {
  const pages: ExtractedPdfPage[] = [];
  let parsedLast = first - 1;
  let cutPage: { page: number; keptChars: number } | undefined;
  /** Exact length of what `readPdf` will print for the pages kept, note excluded. */
  let printedChars = 0;
  let stoppedByCap = false;
  for (let page = first; page <= last; page++) {
    if (abortSignal?.aborted) throw new Error('PDF parsing cancelled.');
    const content = await (await document.getPage(page)).getTextContent();
    const text = content.items
      .map((item) => ('str' in item ? item.str : ''))
      .join(' ')
      .trim();
    const separator = pages.length === 0 ? 0 : 1;
    const printed = pagePrinted(page, text).length;
    if (bodyBudget !== undefined && printedChars + separator + printed > bodyBudget) {
      stoppedByCap = true;
      // Omit pages that do not fit so the note can direct the next read; truncate only the first page to avoid an empty answer.
      const headerLength = `--- page ${page} ---\n`.length;
      if (pages.length === 0 && bodyBudget > headerLength) {
        const body = pageBody(page, text).slice(0, bodyBudget - headerLength);
        pages.push({ page, text: body });
        cutPage = { page, keptChars: body.length };
        parsedLast = page;
      }
      break;
    }
    printedChars += separator + printed;
    pages.push({ page, text });
    parsedLast = page;
  }
  return { pages, parsedLast, cutPage, stoppedByCap };
}

/** The parsed pages, plus every page the document holds that this parse did not
 *  read — those outside the requested range, or the tail the budget cut. */
function documentResult(
  collected: PageCollect,
  numPages: number,
  first: number,
): ExtractedPdfDocument {
  const notRead: PdfPageRange[] = [];
  if (first > 1) notRead.push({ first: 1, last: first - 1 });
  if (collected.parsedLast < numPages)
    notRead.push({ first: collected.parsedLast + 1, last: numPages });
  return {
    pages: collected.pages,
    numPages,
    ...(notRead.length ? { notRead } : {}),
    ...(collected.stoppedByCap ? { stoppedByCap: true } : {}),
    ...(collected.cutPage ? { cutPage: collected.cutPage } : {}),
  };
}

function isPasswordException(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'PasswordException'
  );
}

/** The error a failed parse becomes: a cancelled read, an encrypted PDF, or a
 *  parse error quoting what pdf.js said. A page-range refusal is not a parse
 *  failure and goes out unchanged. */
function pdfFailure(error: unknown, abortSignal: AbortSignal | undefined): Error {
  if (error instanceof PdfPageRangeError) return error;
  if (abortSignal?.aborted) return new Error('PDF parsing cancelled.');
  if (isPasswordException(error))
    return new Error('PDF is encrypted; encrypted PDFs are unsupported.');
  return new Error(`PDF parse error: ${error instanceof Error ? error.message : String(error)}`);
}

export async function extractPdfPages(
  bytes: Uint8Array,
  abortSignal?: AbortSignal,
  options: PdfReadOptions = {},
): Promise<ExtractedPdfDocument> {
  if (abortSignal?.aborted) throw new Error('PDF parsing cancelled.');
  // The legacy build this resolves to needs two globals the extension host does not
  // have: it throws at module scope (`const SCALE_MATRIX = new DOMMatrix();`)
  // without a `DOMMatrix`, which is every packaged run (F-01), and its feature test
  // destructures `navigator` outright (F-19). Its worker asks for a `DOMMatrix`
  // again mid-read for a PDF with Type3 glyphs, so the shim has to span the read,
  // and `withDomMatrix` puts every global back when it ends so no other extension in
  // the shared host sees them. See src/documents/pdfDomMatrix.ts.
  return withDomMatrix(async () => {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    // The extension host is not a plain-node global shape, and one of pdf.js's own
    // node defaults matters here: with its `isNodeJS` test false (pdf.mjs:6388) it
    // neither disables the worker nor defaults `GlobalWorkerOptions.workerSrc`
    // (pdf.mjs:21915-21918), and `PDFWorker.#initialize` reads that getter outside
    // its try (pdf.mjs:21987) — so with nothing set, every read dies with
    // `No "GlobalWorkerOptions.workerSrc" specified` before a single page is
    // parsed. Pointing it at the worker the build already ships beside the bundle
    // (scripts/esbuild-options.mjs `copyPdfJs`) lets pdf.js fall back to its
    // main-thread fake worker, which is what a host with no `Worker` and no
    // `window` reaches anyway (pdf.mjs:21982-22048). In plain node — vitest, and
    // the bundle gate with its host marks off — the default is already there, so
    // this never overwrites it.
    if (!pdfjs.GlobalWorkerOptions.workerSrc) {
      pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(
        path.join(__dirname, 'pdf.worker.mjs'),
      ).href;
    }
    const loading = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      useWorkerFetch: false,
      isEvalSupported: false,
    });
    const onAbort = () => {
      logDetachedRejection(loading.destroy(), 'documents: close a parsed PDF document');
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    let document: PdfDocument | undefined;
    try {
      document = await loading.promise;
      const numPages = document.numPages;
      const { first, last } = checkedRange(options, numPages);
      // Reserve room for the trailing note before accepting pages, so the cap includes the full result.
      const bodyBudget =
        options.maxTextChars === undefined
          ? undefined
          : options.maxTextChars - OMISSION_NOTE_RESERVE_CHARS;
      const collected = await collectPages(document, first, last, bodyBudget, abortSignal);
      return documentResult(collected, numPages, first);
    } catch (error) {
      throw pdfFailure(error, abortSignal);
    } finally {
      if (document) await document.destroy();
      else await loading.destroy();
      abortSignal?.removeEventListener('abort', onAbort);
    }
  });
}

export async function readPdf(
  bytes: Uint8Array,
  abortSignal?: AbortSignal,
  options: PdfReadOptions = {},
): Promise<string> {
  const extracted = await extractPdfPages(bytes, abortSignal, options);
  const text = extracted.pages.map(({ page, text }) => pagePrinted(page, text)).join('\n');
  if (!extracted.notRead && !extracted.cutPage) return text;
  const note = omissionNote(extracted);
  // A budget too small for even one page header leaves no page to print, so the
  // note is the whole answer — and it still names where the model should read on.
  return text ? `${text}\n${note}` : note;
}

/**
 * Names the pages this read did not parse, so a page range or a capped read
 * never looks like the whole document. For a read its own character budget
 * cut off, it also suggests the next window: the model cannot work out from
 * the note how many pages will fit, and guessing sends it back for another
 * whole read of a file it has already paid to open.
 */
function omissionNote(extracted: ExtractedPdfDocument): string {
  const notRead = extracted.notRead ?? [];
  const list = notRead
    .map((range) =>
      range.first === range.last ? `${range.first}` : `${range.first}-${range.last}`,
    )
    .join(', ');
  const tail = notRead[notRead.length - 1];
  const parts: string[] = [];
  if (extracted.cutPage) {
    const cut = extracted.cutPage;
    parts.push(
      tail
        ? `page ${cut.page} cut at ${cut.keptChars} chars`
        : `page ${cut.page} is longer than one read can print, so only its first ${cut.keptChars} chars are shown`,
    );
  }
  if (list) parts.push(`pages ${list} of ${extracted.numPages} not read`);
  if (extracted.stoppedByCap && tail) {
    const window = Math.min(tail.first + SUGGESTED_PAGE_WINDOW - 1, extracted.numPages);
    parts.push(`read them with pages: "${tail.first}-${window}"`);
  }
  return `(${parts.join('; ')})`;
}
