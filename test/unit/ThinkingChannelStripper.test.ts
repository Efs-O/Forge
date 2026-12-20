import { describe, expect, it } from 'vitest';
import {
  QuoteParityTracker,
  ThinkRouter,
  ThinkingChannelStripper,
  decideQuoteSplit,
  stripCarry,
  stripThinkingFromFullText,
} from '../../src/llm/ThinkingChannelStripper';

describe('ThinkingChannelStripper', () => {
  it('strips inline thinking segments from a full response', () => {
    const text = 'Visible<think>hidden</think> tail';
    expect(stripThinkingFromFullText(text)).toBe('Visible tail');
  });

  it('handles channel markers split across streamed chunks', () => {
    const stripper = new ThinkingChannelStripper();
    const chunks = ['Hello<thi', 'nk>secret</t', 'hink> world'];
    const visible = chunks.map((chunk) => stripper.push(chunk)).join('');
    expect(visible).toBe('Hello world');
  });

  it('drops thought channel markers without removing visible text after them', () => {
    const stripper = new ThinkingChannelStripper();
    const chunks = ['A thought<|cha', 'nnel>hidden<channel|>B'];
    const visible = chunks.map((chunk) => stripper.push(chunk)).join('');
    expect(visible).toBe('A B');
  });
});

describe('quoted think markers are text, not channel ends', () => {
  it('keeps a close marker inside backticks as thinking text', () => {
    const text = '<think>the subject `</think>` in a code span</think>the answer';
    expect(stripThinkingFromFullText(text)).toBe('the answer');
  });

  it('keeps a close marker inside double quotes as thinking text', () => {
    const text = '<think>the tag "</think> is quoted here</think>the answer';
    expect(stripThinkingFromFullText(text)).toBe('the answer');
  });

  it('keeps a close marker inside single quotes as thinking text', () => {
    const text = "<think>the tag '</think> is quoted here</think>the answer";
    expect(stripThinkingFromFullText(text)).toBe('the answer');
  });

  it('ends the thinking at a real close marker that follows a quoted one', () => {
    const text = '<think>quote `</think>` then the real end\n</think>visible';
    expect(stripThinkingFromFullText(text)).toBe('visible');
  });

  it('treats a marker in the middle of a code span as quoted text', () => {
    const text = '<think>use `the tag </think> here` then end</think>visible';
    expect(stripThinkingFromFullText(text)).toBe('visible');
  });

  it('ends the thinking at a marker a line break follows, even after a quote char', () => {
    const text = '<think>think`</think>\nanswer';
    expect(stripThinkingFromFullText(text)).toBe('\nanswer');
  });

  it('handles quoted markers split across every chunk boundary', () => {
    const text = '<think>a `</think>` b "</think>" c</think>the answer';
    for (let i = 1; i < text.length; i++) {
      const stripper = new ThinkingChannelStripper();
      const visible = [stripper.push(text.slice(0, i)), stripper.push(text.slice(i))].join('');
      expect(visible, `split at ${i}`).toBe('the answer');
    }
  });
});

describe('stateful quote rule: validator false negatives', () => {
  it('FN1: a real close tag right after a closed quote ends the thinking', () => {
    // The rule looks at whether an enclosure is open at the marker, not at the
    // character before it: "done" closed before the tag, so the tag is real.
    expect(stripThinkingFromFullText('<think>the word "done"</think>The answer')).toBe(
      'The answer',
    );
  });

  it('FN2: a real close tag right after a closing backtick ends the thinking', () => {
    expect(stripThinkingFromFullText('<think>use `foo`</think>answer')).toBe('answer');
  });

  it('FN3: a stray unmatched backtick does not make a real marker text', () => {
    // The span never closes, so the marker resolves as the real end.
    expect(stripThinkingFromFullText('<think>use a ` mark</think>answer')).toBe('answer');
  });

  it('FN3 holds across chunks: the unclosed span still resolves the marker real', () => {
    const stripper = new ThinkingChannelStripper();
    const visible = [stripper.push('<think>use a ` mark</think>'), stripper.push('answer')].join(
      '',
    );
    expect(visible).toBe('answer');
  });

  it('FN4: a quoted marker resolves as text and the real close after a newline flips', () => {
    expect(stripThinkingFromFullText('<think>say "</think>" then\n</think>answer')).toBe('answer');
  });

  it('FN5: a held marker resolved by the next chunk with no newline ends the thinking', () => {
    expect(stripThinkingFromFullText('<think>x"</think>more')).toBe('more');
    const stripper = new ThinkingChannelStripper();
    const visible = [stripper.push('<think>x"</think>'), stripper.push('more')].join('');
    expect(visible).toBe('more');
  });

  it('FN6: a quote before a close tag that a newline follows is the real end', () => {
    expect(stripThinkingFromFullText('<think>x"</think>\nmore')).toBe('\nmore');
  });

  it('FN7: a held marker at the end of the stream leaks nothing', () => {
    const stripper = new ThinkingChannelStripper();
    const a = stripper.push('<think>x"</think>');
    const b = stripper.push('');
    expect(a + b).toBe('');
  });

  it('FN9: a code span that ends the line still lets the real close on the next line flip', () => {
    const text = '<think>the span `</think>` ends the line\n</think>answer';
    expect(stripThinkingFromFullText(text)).toBe('answer');
  });

  it('the incident shape stays fixed across every chunk split point', () => {
    const text =
      '<think>reading 72aaa2c9b: `</think>` in the middle of an inline code span is a quote\nmore thinking\n</think>\nanswer';
    for (let i = 1; i < text.length; i++) {
      const stripper = new ThinkingChannelStripper();
      const visible = [stripper.push(text.slice(0, i)), stripper.push(text.slice(i))].join('');
      expect(visible, `split at ${i}`).toBe('\nanswer');
    }
  });

  it('an apostrophe inside thinking does not make the real close text', () => {
    expect(stripThinkingFromFullText("<think>it's fine</think>answer")).toBe('answer');
  });

  it('a line break resets a stray span so the real close flips', () => {
    expect(stripThinkingFromFullText('<think>use a `\nmark</think>answer')).toBe('answer');
  });
});

describe('contraction apostrophes and per-line parity reset', () => {
  const OPEN = '<' + 'think>';
  const CLOSE = '</' + 'think>';

  it('ignores ASCII contraction apostrophes before and after the close tag', () => {
    expect(
      stripThinkingFromFullText(`${OPEN}I don't need to think here${CLOSE} it's obvious.`),
    ).toBe(" it's obvious.");
    expect(stripThinkingFromFullText(`${OPEN}it's${CLOSE} it's fine`)).toBe(" it's fine");
  });

  it('ignores typographic contraction apostrophes (U+2019) before and after the close tag', () => {
    expect(
      stripThinkingFromFullText(
        `${OPEN}I don\u2019t need to think here${CLOSE} it\u2019s obvious.`,
      ),
    ).toBe(' it\u2019s obvious.');
  });

  it('handles a contraction apostrophe split across a chunk boundary', () => {
    const stripper = new ThinkingChannelStripper();
    const visible = [
      stripper.push(`${OPEN}I don'`),
      stripper.push(`t need to think here${CLOSE} it's obvious.`),
    ].join('');
    expect(visible).toBe(" it's obvious.");
  });

  it('pins double-quote and backtick behaviour when a stray opener before has a closer after on the same line', () => {
    expect(stripThinkingFromFullText(`${OPEN}"unterminated${CLOSE} "quoted"`)).toBe('');
    expect(stripThinkingFromFullText(`${OPEN}use a \` mark${CLOSE} a \`span\` after`)).toBe('');
  });

  it('resets per-line quote parity once a marker resolves real so later markers on the line still flip', () => {
    expect(stripThinkingFromFullText(`${OPEN}don't end here${CLOSE} then ${OPEN} nested?`)).toBe(
      ' then ',
    );
    expect(
      stripThinkingFromFullText(`${OPEN}use a \` mark${CLOSE} then ${OPEN} and ${OPEN} nested?`),
    ).toBe(' then ');
  });

  it('still treats a double-quoted close marker as text when another close marker follows on the line', () => {
    expect(stripThinkingFromFullText(`${OPEN}"${CLOSE} mid ${CLOSE} end`)).toBe(' end');
  });
});

describe('QuoteParityTracker and decideQuoteSplit', () => {
  it('tracks inline code, double quote, and single quote parity across chunks', () => {
    const tracker = new QuoteParityTracker();
    tracker.scan('the template writes `');
    expect(tracker.hasOpenEnclosure).toBe(true);
    expect(tracker.snapshot().inCode).toBe(true);
    tracker.scan('</think>`');
    expect(tracker.hasOpenEnclosure).toBe(false);

    tracker.scan('say "hello');
    expect(tracker.snapshot().inDouble).toBe(true);
    tracker.scan('\nnext line');
    expect(tracker.hasOpenEnclosure).toBe(false);

    tracker.scan("don'");
    tracker.scan('t break');
    expect(tracker.snapshot().inSingle).toBe(false);

    tracker.scan("open 'single");
    expect(tracker.snapshot().inSingle).toBe(true);
    tracker.reset();
    expect(tracker.hasOpenEnclosure).toBe(false);
  });

  it('triggers on the incident quote-split shapes and releases honest continuations', () => {
    const openCode = new QuoteParityTracker();
    openCode.scan('writing `');
    expect(decideQuoteSplit('` more', openCode.snapshot())).toBe('trigger');
    expect(decideQuoteSplit('answer`? still thinking', openCode.snapshot())).toBe('trigger');
    expect(decideQuoteSplit('hello', openCode.snapshot())).toBe('undecided');
    expect(decideQuoteSplit('hello world\nsecond line', openCode.snapshot())).toBe('release');
    expect(decideQuoteSplit('a'.repeat(63), openCode.snapshot())).toBe('undecided');
    expect(decideQuoteSplit('a'.repeat(64), openCode.snapshot())).toBe('release');

    const openSingle = new QuoteParityTracker();
    openSingle.scan("note '");
    expect(decideQuoteSplit('` code after open single', openSingle.snapshot())).toBe('trigger');
    expect(decideQuoteSplit("' closed single", openSingle.snapshot())).toBe('trigger');

    const openDouble = new QuoteParityTracker();
    openDouble.scan('say "');
    expect(decideQuoteSplit('word" still thinking', openDouble.snapshot())).toBe('trigger');

    const none = new QuoteParityTracker();
    none.scan('normal reasoning.');
    expect(decideQuoteSplit('`code` answer', none.snapshot())).toBe('release');

    const closed = new QuoteParityTracker();
    closed.scan('used `foo`');
    expect(decideQuoteSplit('`answer`', closed.snapshot())).toBe('release');
  });

  it('waits on an ambiguous trailing apostrophe before deciding contraction vs closing quote', () => {
    const openSingle = new QuoteParityTracker();
    openSingle.scan("open '");
    expect(decideQuoteSplit("don'", openSingle.snapshot())).toBe('undecided');
    expect(decideQuoteSplit("don't worry\n", openSingle.snapshot())).toBe('release');
    expect(decideQuoteSplit("don' done", openSingle.snapshot())).toBe('trigger');
  });

  it('seeds ThinkRouter in thinking state, handles carry, and flushes held markers', () => {
    const tracker = new QuoteParityTracker();
    tracker.scan('explaining `');
    const router = new ThinkRouter({ thinking: true, parity: tracker.snapshot() });
    let carry = '';
    const out: Array<[string, boolean]> = [];
    for (const chunk of ['` and `</think>` then </th', 'ink>Answer<']) {
      const [processed, nextCarry] = stripCarry(chunk, carry);
      carry = nextCarry;
      out.push(...router.push(processed));
    }
    if (carry) out.push(...router.push(carry));
    out.push(...router.flush());

    const thinking = out
      .filter(([, isThinking]) => isThinking)
      .map(([s]) => s)
      .join('');
    const visible = out
      .filter(([, isThinking]) => !isThinking)
      .map(([s]) => s)
      .join('');
    expect(thinking).toBe('` and `</think>` then ');
    expect(visible).toBe('Answer<');

    // Held marker at EOF stays in thinking state and is drained by flush().
    const heldTracker = new QuoteParityTracker();
    heldTracker.scan('x"');
    const heldRouter = new ThinkRouter({ thinking: true, parity: heldTracker.snapshot() });
    expect(heldRouter.push('</think>')).toEqual([]);
    expect(heldRouter.flush()).toEqual([['</think>', true]]);
    expect(heldRouter.flush()).toEqual([]);
  });
});
