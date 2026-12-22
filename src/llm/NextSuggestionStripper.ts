import type { ChatMessage } from './types';

/** Only eligible generated answer text belongs here; callers own eligibility. */
export interface NextSuggestionResult {
  text: string;
  suggestion?: string;
}

type Fence = { marker: string; length: number };

/** Streaming suffix recognition without buffering ordinary paragraph lines. */
export class NextSuggestionStripper {
  private mode: 'ordinary' | 'probe' | 'candidate' | 'after' = 'ordinary';
  private held = '';
  private closedTag = false;
  /** The held tag shares its line with earlier text. */
  private inline = false;
  private lastSuggestion: string | undefined;
  private column = 0;
  private fence: Fence | undefined;
  private leadingSpaces = 0;
  private marker = '';
  private markerLength = 0;
  private fencePhase: 'leading' | 'run' | 'rest' = 'leading';
  private fenceTailWhitespace = true;
  private codeSpan = 0;
  private backtickRun = 0;
  private finished = false;

  push(chunk: string): string {
    if (this.finished) throw new Error('NextSuggestionStripper is already finished.');
    let emitted = '';
    // Index by UTF-16 units: neither chunking nor emission rewrites surrogates.
    for (let index = 0; index < chunk.length; index++) {
      const character = chunk[index];
      if (this.mode === 'after') {
        if (/\s/u.test(character)) {
          this.held += character;
          this.trackLine(character);
          continue;
        }
        emitted += this.leaveAfter();
      }
      if (this.mode === 'candidate') emitted += this.pushCandidate(character);
      else if (this.mode === 'probe') emitted += this.pushProbe(character);
      else if (character === '<' && this.canOpenTag()) {
        this.held = '<';
        this.inline = this.column > 0;
        this.mode = 'probe';
      } else {
        emitted += character;
      }
      this.trackLine(character);
    }
    return emitted;
  }

  /** text is only the previously unemitted tail, never the complete answer. */
  finish(): NextSuggestionResult {
    if (this.finished) return { text: '' };
    this.finished = true;
    const reserved =
      this.mode === 'after' ||
      (this.mode === 'candidate' && (this.closedTag || !this.inline)) ||
      (this.mode === 'probe' && this.held === '<next' && !this.inline);
    const suggestion =
      (reserved ? parseSuggestionFromHeld(this.held) : undefined) ?? this.lastSuggestion;
    const text = reserved ? '' : this.held;
    return suggestion ? { text, suggestion } : { text };
  }

  /** More text follows the held tag line: returns what was literal after all. */
  private leaveAfter(): string {
    // A standalone closed tag keeps its suggestion even when a footer or more
    // prose follows on later lines; the held line is dropped. An unclosed tag,
    // or one that shares its line with prose, is ordinary literal text.
    const standalone = this.closedTag && !this.inline;
    if (standalone) this.lastSuggestion = parseSuggestionFromHeld(this.held) ?? this.lastSuggestion;
    return standalone ? this.release('') : this.release(this.held);
  }

  private pushCandidate(character: string): string {
    this.held += character;
    // A closed tag with trailing prose is ordinary literal text.
    if (this.closedTag && !/\s/u.test(character)) return this.release(this.held);
    if (this.held.endsWith('</next>')) this.closedTag = true;
    if (character === '\n') {
      // Prose naming the tag ("the <next> line") must not wait for the end.
      if (this.inline && !this.closedTag) return this.release(this.held);
      this.mode = 'after';
    }
    return '';
  }

  private pushProbe(character: string): string {
    this.held += character;
    if (this.held === '<next>') {
      this.mode = 'candidate';
      this.closedTag = false;
      return '';
    }
    return '<next>'.startsWith(this.held) ? '' : this.release(this.held);
  }

  private release(text: string): string {
    this.held = '';
    this.mode = 'ordinary';
    return text;
  }

  /** Models also close a short reply with the tag on the prose line itself. */
  private canOpenTag(): boolean {
    if (this.fence) return false;
    const indentedCode =
      this.fencePhase === 'rest' && this.markerLength === 0 && this.fenceTailWhitespace;
    return !indentedCode && this.codeSpanAfterRun() === 0;
  }

  /** Length of the backtick run that opened the current code span, 0 outside one. */
  private codeSpanAfterRun(): number {
    if (this.backtickRun === 0) return this.codeSpan;
    if (this.codeSpan === 0) return this.backtickRun;
    return this.codeSpan === this.backtickRun ? 0 : this.codeSpan;
  }

  /** Fence metadata is bounded; even long ordinary/code lines stream directly. */
  private trackLine(character: string): void {
    if (character === '\n') {
      if (this.markerLength >= 3) {
        if (!this.fence) this.fence = { marker: this.marker, length: this.markerLength };
        else if (
          this.marker === this.fence.marker &&
          this.markerLength >= this.fence.length &&
          this.fenceTailWhitespace
        )
          this.fence = undefined;
      }
      this.column = 0;
      this.leadingSpaces = 0;
      this.marker = '';
      this.markerLength = 0;
      this.fencePhase = 'leading';
      this.fenceTailWhitespace = true;
      this.codeSpan = 0;
      this.backtickRun = 0;
      return;
    }
    this.column++;
    if (character === '`') this.backtickRun++;
    else {
      this.codeSpan = this.codeSpanAfterRun();
      this.backtickRun = 0;
    }
    if (this.fencePhase === 'leading') {
      if (character === ' ' && this.leadingSpaces < 3) {
        this.leadingSpaces++;
        return;
      }
      if (character === '`' || character === '~') {
        this.marker = character;
        this.markerLength = 1;
        this.fencePhase = 'run';
        return;
      }
      this.fencePhase = 'rest';
    } else if (this.fencePhase === 'run') {
      if (character === this.marker) {
        this.markerLength++;
        return;
      }
      this.fencePhase = 'rest';
    }
    if (!/\s/u.test(character)) this.fenceTailWhitespace = false;
  }
}

/**
 * The model's own closing question written in the user's place ("Want anything
 * else?", session 585eaa31 on 0.17.237). Tab would send it as the user's words,
 * and restoreNextSuggestions would show it back to the model as a good line, so
 * it is dropped rather than kept. A question the user would ask the agent
 * ("should I restart it?", "what does this line do?") does not match.
 */
const ASKS_THE_USER =
  /^(?:do you want|want|would you like|what would you like|what else|anything else|need anything|shall i|how can i help)\b.*\?$/iu;

function asksTheUser(suggestion: string): boolean {
  return ASKS_THE_USER.test(suggestion) || /\banything else\b.*\?$/iu.test(suggestion);
}

/** First-line-only suggestion parse, shared by the streaming flush and finish. */
function parseSuggestionFromHeld(held: string): string | undefined {
  const line = held.split('\n', 1)[0];
  const close = line.indexOf('</next>', '<next>'.length);
  if (close < 0) return undefined; // Reserved, unclosed final line.
  const inner = line.slice('<next>'.length, close).trim().replace(/\s+/gu, ' ');
  return inner.length > 0 && inner.length <= 200 && !asksTheUser(inner) ? inner : undefined;
}

/** Final extraction shares the exact streaming grammar and preserves body bytes. */
export function extractNextSuggestion(text: string): NextSuggestionResult {
  const stripper = new NextSuggestionStripper();
  const emitted = stripper.push(text);
  const tail = stripper.finish();
  return { ...tail, text: emitted + tail.text };
}

/**
 * Model-facing copy with each kept suggestion back as its reply's last line.
 *
 * Stored replies have the line stripped, while the thinking sent back under
 * preserve_thinking still plans it, so the history taught the model to plan
 * the line and then leave it out (session 3ea1360e: five misses in a row whose
 * thinking drafted the line). Restoring it also matches the tokens the server
 * already has cached for that reply. The transcript itself never changes.
 */
export function restoreNextSuggestions(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) =>
    m.role === 'assistant' && m.nextSuggestion && typeof m.content === 'string'
      ? {
          ...m,
          content: `${m.content}${m.content.endsWith('\n') ? '' : '\n'}<next>${m.nextSuggestion}</next>`,
        }
      : m,
  );
}
