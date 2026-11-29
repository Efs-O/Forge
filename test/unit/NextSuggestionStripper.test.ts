import { describe, expect, it } from 'vitest';
import {
  extractNextSuggestion,
  NextSuggestionStripper,
} from '../../src/llm/NextSuggestionStripper';

const cases: [string, string, string?][] = [
  ['', ''],
  ['Ordinary paragraph without a newline.', 'Ordinary paragraph without a newline.'],
  ['Answer\n<next> run   the tests </next>', 'Answer\n', 'run the tests'],
  ['Answer\r\n<next> Καλημέρα 🌍 </next> \t\r\n \r\n', 'Answer\r\n', 'Καλημέρα 🌍'],
  ['<next></next>', ''],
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
  ['Body <next>literal</next>', 'Body <next>literal</next>'],
  [' <next>literal</next>', ' <next>literal</next>'],
  ['<next>first</next>\nMore answer', '<next>first</next>\nMore answer'],
  ['<next>first</next>\n\n<next>second</next>\n', '<next>first</next>\n\n', 'second'],
  ['<next>first</next>\n \n  ordinary', '<next>first</next>\n \n  ordinary'],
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
