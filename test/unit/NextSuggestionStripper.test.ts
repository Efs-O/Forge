import { describe, expect, it } from 'vitest';
import {
  extractNextSuggestion,
  NextSuggestionStripper,
  restoreNextSuggestions,
} from '../../src/llm/NextSuggestionStripper';
import type { ChatMessage } from '../../src/llm/types';

const cases: [string, string, string?][] = [
  ['', ''],
  ['Ordinary paragraph without a newline.', 'Ordinary paragraph without a newline.'],
  ['Answer\n<next> run   the tests </next>', 'Answer\n', 'run the tests'],
  ['Answer\r\n<next> Καλημέρα 🌍 </next> \t\r\n \r\n', 'Answer\r\n', 'Καλημέρα 🌍'],
  ['<next></next>', ''],
  // The model's question to the user is dropped; the user's own questions stay.
  ['Done.\n<next>Want anything else?</next>', 'Done.\n'],
  ['Done.\n<next>what would you like to do?</next>', 'Done.\n'],
  ['Done.\n<next>Would you like me to run the tests?</next>', 'Done.\n'],
  ['Done.\n<next>Is there anything else you need?</next>', 'Done.\n'],
  ['Done.\n<next>should I restart it?</next>', 'Done.\n', 'should I restart it?'],
  ['Done.\n<next>do you see the log?</next>', 'Done.\n', 'do you see the log?'],
  ['Done.\n<next>what does this line do?</next>', 'Done.\n', 'what does this line do?'],
  ['Done.\n<next>want the tail of the log</next>', 'Done.\n', 'want the tail of the log'],
  ['<next> \t </next>', ''],
  [`<next>${'a'.repeat(201)}</next>`, ''],
  [`<next>${'a'.repeat(200)}</next>`, '', 'a'.repeat(200)],
  [`<next>${'🌍'.repeat(100)}</next>`, '', '🌍'.repeat(100)],
  [`<next>${'🌍'.repeat(101)}</next>`, ''],
  ['Body\n<next>unfinished', 'Body\n'],
  ['Body\n<next>unfinished\n\t \n', 'Body\n'],
  ['Body\n<next', 'Body\n'],
  ['Body\n<next\n', 'Body\n<next\n'],
  ['Body\n<ne', 'Body\n<ne'],
  ['<', '<'],
  ['<nextx>ordinary</next>', '<nextx>ordinary</next>'],
  ['<next attr>ordinary</next>', '<next attr>ordinary</next>'],
  ['</next>', '</next>'],
  ['<next>hint</next> later', '<next>hint</next> later'],
  // The tag on the prose line itself, as the reply's very end, is still the hint.
  [
    "hey! how's it going? <next>can you check the active Strata json</next>",
    "hey! how's it going? ",
    'can you check the active Strata json',
  ],
  ['Body <next>hint</next> \n\n', 'Body ', 'hint'],
  ['Run `npm test` now. <next>hint</next>', 'Run `npm test` now. ', 'hint'],
  [' <next>hint</next>', ' ', 'hint'],
  ['Done. <next>Want anything else?</next>', 'Done. '],
  // Prose about the tag stays.
  ['Body <next>literal</next> later', 'Body <next>literal</next> later'],
  ['Body <next>literal</next>\nMore', 'Body <next>literal</next>\nMore'],
  ['The <next> line is hidden.', 'The <next> line is hidden.'],
  ['The <next> line\nis hidden.', 'The <next> line\nis hidden.'],
  ['Body <next', 'Body <next'],
  ['Use `<next>literal</next>', 'Use `<next>literal</next>'],
  ['Use ``a ` <next>literal</next>', 'Use ``a ` <next>literal</next>'],
  ['    <next>literal</next>', '    <next>literal</next>'],
  ['\t<next>literal</next>', '\t<next>literal</next>'],
  ['<next>first</next>\nMore answer', 'More answer', 'first'],
  ['<next>first</next>\n\n<next>second</next>\n', '', 'second'],
  ['<next>first</next>\n \n  ordinary', 'ordinary', 'first'],
  ['<next>unfinished\nMore answer', '<next>unfinished\nMore answer'],
  ['<next></next>\nMore answer', 'More answer'],
  [
    'Summary.\n\n<next>report the review verdict</next>\n\nDetail for the record: docs/plans/x.md',
    'Summary.\n\nDetail for the record: docs/plans/x.md',
    'report the review verdict',
  ],
  ['```text\n<next>literal</next>\n```', '```text\n<next>literal</next>\n```'],
  ['```\n<next>literal</next>', '```\n<next>literal</next>'],
  [
    '~~~text\n<next>literal</next>\n~~~\n<next>real</next>',
    '~~~text\n<next>literal</next>\n~~~\n',
    'real',
  ],
  ['````\n```\n<next>literal</next>', '````\n```\n<next>literal</next>'],
  ['```\n~~~\n<next>literal</next>', '```\n~~~\n<next>literal</next>'],
  ['~~~\n~~~ trailing\n<next>literal</next>', '~~~\n~~~ trailing\n<next>literal</next>'],
  [
    '   ````js\r\ncode\r\n   `````\t\r\n<next>real</next>',
    '   ````js\r\ncode\r\n   `````\t\r\n',
    'real',
  ],
  ['    ```\n<next>real</next>', '    ```\n', 'real'],
  ['~~~\n    ~~~\n<next>literal</next>', '~~~\n    ~~~\n<next>literal</next>'],
];

describe('next suggestion grammar', () => {
  it.each(cases)('extracts %j without changing literal body text', (input, text, suggestion) => {
    expect(extractNextSuggestion(input)).toEqual(
      suggestion === undefined ? { text } : { text, suggestion },
    );
  });

  it.each(cases)('matches final extraction at every two-chunk boundary: %j', (input) => {
    const expected = extractNextSuggestion(input);
    for (let split = 0; split <= input.length; split++) {
      const parser = new NextSuggestionStripper();
      const emitted = parser.push(input.slice(0, split)) + parser.push(input.slice(split));
      const tail = parser.finish();
      expect({ ...tail, text: emitted + tail.text }).toEqual(expected);
      expect(parser.finish()).toEqual({ text: '' });
    }
  });

  it.each(cases)('matches final extraction with one UTF-16 unit per chunk: %j', (input) => {
    const parser = new NextSuggestionStripper();
    let text = '';
    for (let index = 0; index < input.length; index++) text += parser.push(input[index]);
    const tail = parser.finish();
    expect({ ...tail, text: text + tail.text }).toEqual(extractNextSuggestion(input));
  });

  it('emits ordinary paragraphs immediately, including preceding newlines', () => {
    const parser = new NextSuggestionStripper();
    expect(parser.push('A long ordinary paragraph')).toBe('A long ordinary paragraph');
    expect(parser.push('\n')).toBe('\n');
    expect(parser.push('<ne')).toBe('');
    expect(parser.push('xt>test</next>')).toBe('');
    expect(parser.finish()).toEqual({ text: '', suggestion: 'test' });
    expect(() => parser.push('later')).toThrow('already finished');
  });

  it('releases an opening prefix immediately when it proves ordinary', () => {
    const parser = new NextSuggestionStripper();
    expect(parser.push('<ne')).toBe('');
    expect(parser.push('ver literal')).toBe('<never literal');
    expect(parser.finish()).toEqual({ text: '' });
  });

  it('releases closed candidates as soon as trailing prose proves them literal', () => {
    const parser = new NextSuggestionStripper();
    expect(parser.push('<next>test</next>')).toBe('');
    expect(parser.push(' ordinary')).toBe('<next>test</next> ordinary');
    expect(parser.finish()).toEqual({ text: '' });
  });
});

describe('restoreNextSuggestions', () => {
  it('puts a kept suggestion back as the last line of the model-facing copy only', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'Done.\n\n', nextSuggestion: 'run tests' },
      { role: 'assistant', content: 'No newline', nextSuggestion: 'next one' },
      { role: 'assistant', content: 'Plain reply\n' },
      { role: 'user', content: 'user text', nextSuggestion: 'ignored' } as ChatMessage,
    ];
    const restored = restoreNextSuggestions(messages);
    expect(restored.map((m) => m.content)).toEqual([
      'go',
      'Done.\n\n<next>run tests</next>',
      'No newline\n<next>next one</next>',
      'Plain reply\n',
      'user text',
    ]);
    expect(messages[1].content).toBe('Done.\n\n');
    expect(restored[3]).toBe(messages[3]);
    expect(extractNextSuggestion(restored[1].content as string)).toEqual({
      text: 'Done.\n\n',
      suggestion: 'run tests',
    });
  });
});
