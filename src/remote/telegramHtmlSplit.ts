/**
 * Splits Telegram HTML into messages that fit, and reduces one of them to plain
 * text when Telegram refuses to parse it.
 *
 * Telegram's limit counts visible text after entity parsing, so a tag never costs
 * room — but a chunk may not end inside a tag or an entity, and a tag left open at
 * the cut makes the whole message unparseable. Every chunk therefore closes what it
 * opened and reopens it, attributes and all, at the next one, so each chunk stands
 * on its own and the answer reads as one message split in two.
 *
 * Forge emits `b i u s code pre a blockquote` and escapes everything else (see
 * `telegramHtml.ts`), but the scanner tracks whatever tag it meets: reopening keeps
 * the attributes the tag was written with, so `<blockquote expandable>` and an
 * `<a href="...">` survive the cut.
 */
import { TELEGRAM_TEXT_LIMIT } from './TelegramText';

/** Telegram HTML has one tag that never wraps text. */
const VOID_TAGS = new Set(['br']);

/** The entities `escapeTelegramHtml` writes, and the character each stands for. */
const NAMED_ENTITIES: Readonly<Record<string, string | undefined>> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
};

/** An entity as written, bounded so a bare `&` stays text. */
const ENTITY_RE = /&(?:#[0-9]{1,7};|[A-Za-z][A-Za-z0-9]{1,31};)/uy;
/** One code point, so a cut can never land between a pair's halves. */
const CODE_POINT_RE = /[\s\S]/uy;
/** The tag name at the head of a tag's inside: `b`, `/b`, `a href=...`. */
const TAG_NAME_RE = /^\/?\s*([a-zA-Z][a-zA-Z0-9-]*)/u;

interface TagScan {
  /** Index just past the tag's `>`. */
  end: number;
  name: string;
  closing: boolean;
  void: boolean;
}

interface OpenTag {
  /** The opening tag exactly as written, so reopening keeps its attributes. */
  source: string;
  name: string;
}

type HtmlToken =
  | { kind: 'tag'; source: string; scan: TagScan }
  | { kind: 'entity'; source: string }
  | { kind: 'text'; source: string };

/**
 * Reads the tag at `start`. Quoted attribute values are skipped, so a `>` inside
 * an `href` does not end the tag early. A `<` with no `>` is not a tag, and nor
 * is one whose inside does not open with a tag name (`< 5 >`): `undefined` tells
 * the caller to keep the whole thing as visible text, because pushing an empty
 * tag would close as `</>` and drop its characters from the visible count.
 */
function scanTag(html: string, start: number): TagScan | undefined {
  let quote: string | undefined;
  for (let index = start + 1; index < html.length; index += 1) {
    const character = html[index];
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character !== '>') continue;
    const inner = html.slice(start + 1, index);
    const name = TAG_NAME_RE.exec(inner)?.[1];
    if (name === undefined) return undefined;
    const lowercased = name.toLowerCase();
    const closing = inner.startsWith('/');
    return {
      end: index + 1,
      name: lowercased,
      closing,
      void: !closing && VOID_TAGS.has(lowercased),
    };
  }
  return undefined;
}

/** Yields the message as tags, entities and single visible code points. */
function* htmlTokens(html: string): Generator<HtmlToken> {
  let index = 0;
  while (index < html.length) {
    const character = html[index];
    if (character === '<') {
      const scan = scanTag(html, index);
      if (scan === undefined) {
        yield { kind: 'text', source: character };
        index += 1;
        continue;
      }
      yield { kind: 'tag', source: html.slice(index, scan.end), scan };
      index = scan.end;
      continue;
    }
    if (character === '&') {
      ENTITY_RE.lastIndex = index;
      const entity = ENTITY_RE.exec(html);
      if (entity !== null) {
        yield { kind: 'entity', source: entity[0] };
        index += entity[0].length;
        continue;
      }
    }
    CODE_POINT_RE.lastIndex = index;
    const codePoint = CODE_POINT_RE.exec(html);
    // Past the end of the message: the loop bound says there is one left, so a
    // miss here means the string moved under us. Stop rather than spin.
    if (codePoint === null) return;
    yield { kind: 'text', source: codePoint[0] };
    index += codePoint[0].length;
  }
}

function closeTags(open: readonly OpenTag[]): string {
  return open
    .map((tag) => `</${tag.name}>`)
    .reverse()
    .join('');
}

function openTags(open: readonly OpenTag[]): string {
  return open.map((tag) => tag.source).join('');
}

/** Tracks one tag against the open tags, so a close ends the chunk's nesting. */
function trackTag(open: OpenTag[], scan: TagScan, source: string): void {
  if (scan.void) return;
  if (scan.closing) {
    // A close that does not match what is open is left for Telegram to refuse,
    // which is the same answer it would have given before this splitter existed.
    if (open.at(-1)?.name === scan.name) open.pop();
    return;
  }
  open.push({ source, name: scan.name });
}

/**
 * The parts `html` goes out in, each holding at most `TELEGRAM_TEXT_LIMIT - reserve`
 * units of visible text and balanced on its own.
 */
export function splitTelegramHtml(html: string, reserve = 0): string[] {
  const limit = Math.max(1, TELEGRAM_TEXT_LIMIT - reserve);
  const chunks: string[] = [];
  const open: OpenTag[] = [];
  let buffer = '';
  let units = 0;
  for (const token of htmlTokens(html)) {
    if (token.kind === 'tag') {
      buffer += token.source;
      trackTag(open, token.scan, token.source);
      continue;
    }
    // An entity decodes to one character, so it costs one unit and is never cut.
    const size = token.kind === 'entity' ? 1 : token.source.length;
    if (units > 0 && units + size > limit) {
      chunks.push(`${buffer}${closeTags(open)}`);
      buffer = openTags(open);
      units = 0;
    }
    buffer += token.source;
    units += size;
  }
  if (units > 0) chunks.push(`${buffer}${closeTags(open)}`);
  return chunks.length === 0 ? [''] : chunks;
}

/** Visible characters in HTML: what Telegram counts against its limit. */
export function telegramVisibleLength(html: string): number {
  let units = 0;
  for (const token of htmlTokens(html)) {
    if (token.kind === 'tag') continue;
    units += token.kind === 'entity' ? 1 : token.source.length;
  }
  return units;
}

/**
 * The same message with every tag removed and every entity decoded: what goes out
 * when Telegram refuses to parse a chunk's markup. Only the entities Forge writes
 * are decoded, because Forge escapes the whole message before it adds markup.
 */
export function telegramHtmlToPlain(html: string): string {
  let plain = '';
  for (const token of htmlTokens(html)) {
    if (token.kind === 'tag') continue;
    plain +=
      token.kind === 'entity' ? (NAMED_ENTITIES[token.source] ?? token.source) : token.source;
  }
  return plain;
}
