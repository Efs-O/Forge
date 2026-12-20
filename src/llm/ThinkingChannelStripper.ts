const THINK_OPEN_MARKERS = ['thought<|channel>', '<|channel>', '<|thinking|>', '<think>'] as const;

const THINK_CLOSE_MARKERS = ['<channel|>', '</|thinking|>', '</think>'] as const;

type Marker = (typeof THINK_OPEN_MARKERS)[number] | (typeof THINK_CLOSE_MARKERS)[number];

function findNextMarker(content: string, markers: readonly Marker[]): [number, Marker] | null {
  let best: [number, Marker] | null = null;
  for (const marker of markers) {
    const pos = content.indexOf(marker);
    if (pos === -1) continue;
    if (best === null || pos < best[0] || (pos === best[0] && marker.length < best[1].length)) {
      best = [pos, marker];
    }
  }
  return best;
}

export function stripCarry(raw: string, carry: string): [string, string] {
  const content = `${carry}${raw}`;
  const allTags = [...THINK_OPEN_MARKERS, ...THINK_CLOSE_MARKERS];
  let bestCarry = '';
  for (const tag of allTags) {
    const maxPartial = Math.min(content.length, tag.length - 1);
    for (let i = 1; i <= maxPartial; i++) {
      const candidate = tag.slice(0, i);
      if (content.endsWith(candidate) && candidate.length > bestCarry.length) {
        bestCarry = candidate;
      }
    }
  }
  if (bestCarry) {
    return [
      content.slice(0, content.length - bestCarry.length),
      content.slice(content.length - bestCarry.length),
    ];
  }
  return [content, ''];
}

const LETTER_RE = /\p{L}/u;

function isSingleQuoteChar(ch: string): boolean {
  return ch === "'" || ch === '\u2019';
}

function isContractionApostrophe(text: string, index: number): boolean {
  if (!isSingleQuoteChar(text[index] ?? '')) return false;
  if (index === 0 || index + 1 >= text.length) return false;
  return LETTER_RE.test(text[index - 1]) && LETTER_RE.test(text[index + 1]);
}

type QuoteSplitDecision = 'trigger' | 'release' | 'undecided';

interface QuoteParityState {
  inCode: boolean;
  inDouble: boolean;
  inSingle: boolean;
  prevChar: string;
  pendingApostrophe: boolean;
}

export class QuoteParityTracker {
  // Inline-code tracking on the current line: a backtick opens a span, the next
  // closes it, a line break resets it. A marker inside an open span is the model
  // quoting the tag, not ending the thinking.
  private inCode: boolean;
  // The same parity for " and ' quotes on the current line: a marker inside an
  // open quote is a candidate only while that quote has not closed yet. A quote
  // that closed before the marker leaves the marker real (FN1/FN2).
  private inDouble: boolean;
  private inSingle: boolean;
  private prevChar: string;
  private pendingApostrophe: boolean;

  constructor(seed?: QuoteParityState) {
    this.inCode = seed?.inCode ?? false;
    this.inDouble = seed?.inDouble ?? false;
    this.inSingle = seed?.inSingle ?? false;
    this.prevChar = seed?.prevChar ?? '';
    this.pendingApostrophe = seed?.pendingApostrophe ?? false;
  }

  get hasOpenEnclosure(): boolean {
    return this.inCode || this.inDouble || this.inSingle;
  }

  snapshot(): QuoteParityState {
    return {
      inCode: this.inCode,
      inDouble: this.inDouble,
      inSingle: this.inSingle,
      prevChar: this.prevChar,
      pendingApostrophe: this.pendingApostrophe,
    };
  }

  reset(): void {
    this.inCode = false;
    this.inDouble = false;
    this.inSingle = false;
    this.prevChar = '';
    this.pendingApostrophe = false;
  }

  scan(text: string, nextCharAfter = ''): void {
    if (this.pendingApostrophe) {
      const first = text.length > 0 ? text[0] : nextCharAfter;
      if (first !== '') {
        this.pendingApostrophe = false;
        if (!LETTER_RE.test(first)) this.inSingle = !this.inSingle;
      }
    }
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '\n') {
        this.inCode = false;
        this.inDouble = false;
        this.inSingle = false;
        this.pendingApostrophe = false;
      } else if (ch === '`') {
        this.inCode = !this.inCode;
      } else if (ch === '"') {
        this.inDouble = !this.inDouble;
      } else if (isSingleQuoteChar(ch)) {
        const prev = i > 0 ? text[i - 1] : this.prevChar;
        const next = i + 1 < text.length ? text[i + 1] : nextCharAfter;
        if (LETTER_RE.test(prev)) {
          if (next === '') {
            this.pendingApostrophe = true;
          } else if (!LETTER_RE.test(next)) {
            this.inSingle = !this.inSingle;
          }
        } else {
          this.inSingle = !this.inSingle;
        }
      }
      this.prevChar = ch;
    }
  }
}

function isQuoteOrBacktick(ch: string): boolean {
  return ch === '`' || ch === '"' || isSingleQuoteChar(ch);
}

function lineClosesOpenEnclosure(
  line: string,
  parity: QuoteParityState,
  endUnknown: boolean,
): 'closed' | 'ambiguous' | 'open' {
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '`' && parity.inCode) return 'closed';
    if (ch === '"' && parity.inDouble) return 'closed';
    if (isSingleQuoteChar(ch) && parity.inSingle) {
      if (isContractionApostrophe(line, i)) continue;
      if (endUnknown && i === line.length - 1 && i > 0 && LETTER_RE.test(line[i - 1])) {
        return 'ambiguous';
      }
      return 'closed';
    }
  }
  return 'open';
}

export function decideQuoteSplit(
  head: string,
  parity: QuoteParityState,
  limit = 64,
): QuoteSplitDecision {
  if (!parity.inCode && !parity.inDouble && !parity.inSingle) return 'release';
  const lineEnd = head.search(/[\n\r]/);
  const line = lineEnd === -1 ? head : head.slice(0, lineEnd);
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === ' ' || ch === '\t') continue;
    if (isQuoteOrBacktick(ch)) return 'trigger';
    break;
  }
  const closeCheck = lineClosesOpenEnclosure(line, parity, lineEnd === -1 && head.length < limit);
  if (closeCheck === 'closed') return 'trigger';
  if (closeCheck === 'ambiguous') return 'undecided';
  if (lineEnd !== -1) return 'release';
  if (findNextMarker(line, THINK_CLOSE_MARKERS) !== null) return 'release';
  if (head.length >= limit) return 'release';
  return 'undecided';
}

export class ThinkRouter {
  private thinking: boolean;
  private readonly parity: QuoteParityTracker;
  // A quote-candidate marker whose following character has not arrived yet, held
  // until the next chunk decides whether it ends the thinking.
  private heldMarker: Marker | null = null;

  constructor(options?: { thinking?: boolean; parity?: QuoteParityState }) {
    this.thinking = options?.thinking ?? false;
    this.parity = new QuoteParityTracker(options?.parity);
  }

  push(content: string): Array<[string, boolean]> {
    const result: Array<[string, boolean]> = [];
    let rest = this.heldMarker !== null ? this.heldMarker + content : content;
    this.heldMarker = null;
    while (true) {
      const markers = this.thinking ? THINK_CLOSE_MARKERS : THINK_OPEN_MARKERS;
      const found = findNextMarker(rest, markers);
      if (!found) {
        if (rest) {
          result.push([rest, this.thinking]);
          this.parity.scan(rest);
        }
        return result;
      }
      const [pos, marker] = found;
      const before = rest.slice(0, pos);
      this.parity.scan(before, marker[0]);
      if (before) result.push([before, this.thinking]);
      const after = rest.slice(pos + marker.length);
      if (!this.parity.hasOpenEnclosure) {
        // No quote or code span is open on this line: the marker ends the
        // thinking, even right after a quote character that already closed.
        this.thinking = !this.thinking;
        rest = after;
        continue;
      }
      if (after.length === 0) {
        // The character after the marker has not arrived; hold it to decide.
        this.heldMarker = marker;
        return result;
      }
      const snap = this.parity.snapshot();
      if (quotedMarkerResolvesIn(after, snap.inCode, snap.inDouble, snap.inSingle, markers)) {
        // The line gives evidence the marker is quoted text: the open enclosure
        // closes in what follows, or another marker continues the discussion.
        result.push([marker, this.thinking]);
        rest = after;
        continue;
      }
      // Nothing encloses the marker's end: the enclosure never closed before a
      // line break and no marker follows on the line, so this is the real end
      // of the thinking (a stray backtick, or a quote the stream never closes).
      // Reset per-line parity so a stray opener before the resolved marker does
      // not swallow a later marker on the same line.
      this.parity.reset();
      this.thinking = !this.thinking;
      rest = after;
    }
  }

  flush(): Array<[string, boolean]> {
    if (this.heldMarker === null) return [];
    const marker = this.heldMarker;
    this.heldMarker = null;
    this.parity.scan(marker);
    return [[marker, this.thinking]];
  }
}

// A marker inside an open enclosure is quoted text only while that enclosure
// closes before a line break, or another marker continues the discussion on
// the same line. A stray backtick that never closes, or a quote the rest of
// the stream never closes, leaves the marker as the real end of thinking.
function quotedMarkerResolvesIn(
  after: string,
  inCode: boolean,
  inDouble: boolean,
  inSingle: boolean,
  markers: readonly Marker[],
): boolean {
  const lineEnd = after.search(/[\n\r]/);
  const line = lineEnd === -1 ? after : after.slice(0, lineEnd);
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '`' && inCode) return true;
    if (ch === '"' && inDouble) return true;
    if (isSingleQuoteChar(ch) && inSingle && !isContractionApostrophe(line, i)) return true;
  }
  // The enclosure never closed before the line ended, but a further marker on
  // this line means the model is still discussing markers, so this one is
  // quoted too (the embedded-marker shape of the original quote tests).
  return findNextMarker(line, markers) !== null;
}

export class ThinkingChannelStripper {
  private carry = '';
  private readonly router = new ThinkRouter();

  push(raw: string): string {
    const [processed, nextCarry] = stripCarry(raw, this.carry);
    this.carry = nextCarry;
    const visible: string[] = [];
    for (const [segment, isThinking] of this.router.push(processed)) {
      if (!isThinking && segment) visible.push(segment);
    }
    return visible.join('');
  }
}

export function stripThinkingFromFullText(text: string): string {
  const router = new ThinkRouter();
  return router
    .push(text)
    .filter(([, isThinking]) => !isThinking)
    .map(([segment]) => segment)
    .join('');
}

interface QuoteSplitCallbacks {
  onReasoning: (text: string) => void;
  onVisible: (text: string) => void;
  onDetected?: () => void;
}

export class QuoteSplitGuard {
  private readonly parity = new QuoteParityTracker();
  private headBuffer = '';
  private headDecided = false;
  private contentCarry = '';
  private router: ThinkRouter | null = null;
  private active = false;

  get isQuoteSplit(): boolean {
    return this.active;
  }

  scanReasoning(token: string): void {
    this.parity.scan(token);
  }

  pushContent(token: string, callbacks: QuoteSplitCallbacks): boolean {
    if (this.headDecided && !this.active) return false;
    if (this.active) {
      this.route(token, callbacks);
      return true;
    }
    this.headBuffer += token;
    const decision = decideQuoteSplit(this.headBuffer, this.parity.snapshot());
    if (decision === 'undecided') return true;
    const buffered = this.headBuffer;
    this.headBuffer = '';
    this.headDecided = true;
    if (decision === 'release') {
      callbacks.onVisible(buffered);
      return true;
    }
    this.active = true;
    this.router = new ThinkRouter({ thinking: true, parity: this.parity.snapshot() });
    callbacks.onDetected?.();
    this.route(buffered, callbacks);
    return true;
  }

  flush(callbacks: QuoteSplitCallbacks): void {
    if (this.headBuffer) {
      const buffered = this.headBuffer;
      this.headBuffer = '';
      this.headDecided = true;
      callbacks.onVisible(buffered);
    }
    if (!this.active || !this.router) return;
    if (this.contentCarry) {
      const tail = this.contentCarry;
      this.contentCarry = '';
      this.emitSegments(this.router.push(tail), callbacks);
    }
    this.emitSegments(this.router.flush(), callbacks);
  }

  reset(): void {
    this.parity.reset();
    this.headBuffer = '';
    this.headDecided = false;
    this.contentCarry = '';
    this.router = null;
    this.active = false;
  }

  private route(raw: string, callbacks: QuoteSplitCallbacks): void {
    if (!this.router) return;
    const [processed, nextCarry] = stripCarry(raw, this.contentCarry);
    this.contentCarry = nextCarry;
    this.emitSegments(this.router.push(processed), callbacks);
  }

  private emitSegments(segments: Array<[string, boolean]>, callbacks: QuoteSplitCallbacks): void {
    for (const [segment, isThinking] of segments) {
      if (!segment) continue;
      if (isThinking) callbacks.onReasoning(segment);
      else callbacks.onVisible(segment);
    }
  }
}
