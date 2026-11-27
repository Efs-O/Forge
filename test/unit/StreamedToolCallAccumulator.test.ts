import { describe, expect, it } from 'vitest';
import {
  StreamedToolCallAccumulator,
  type ToolCallDelta,
} from '../../src/llm/StreamedToolCallAccumulator';
import type { ToolCall } from '../../src/llm/types';

/** Collect what flush() hands over. */
function collect(deltas: readonly ToolCallDelta[]): ToolCall[] {
  const received: ToolCall[][] = [];
  const acc = new StreamedToolCallAccumulator(undefined, (calls) => received.push(calls));
  acc.apply(deltas);
  acc.flush();
  acc.flush(); // a second flush must stay a no-op
  expect(received.length).toBe(1);
  return received[0]!;
}

describe('StreamedToolCallAccumulator ids', () => {
  it('gives a streamed call that arrived without an id a generated one', () => {
    // GLM via OpenRouter streamed a call with an empty id and name; the empty
    // id went back on the wire and the next request was refused with HTTP 400.
    const calls = collect([{ index: 0, function: { name: '' } }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.id).toMatch(/^call_[0-9a-f-]{36}$/);
  });

  it('gives two idless calls two different ids', () => {
    const calls = collect([
      { index: 0, function: { name: 'read_file' } },
      { index: 1, function: { name: 'shell' } },
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.id).toMatch(/^call_[0-9a-f-]{36}$/);
    expect(calls[1]!.id).toMatch(/^call_[0-9a-f-]{36}$/);
    expect(calls[1]!.id).not.toBe(calls[0]!.id);
  });

  it('keeps a call that arrived with an id exactly as it came', () => {
    const calls = collect([
      { index: 0, id: 'abc', type: 'function', function: { name: 'read_file', arguments: '{}' } },
    ]);
    expect(calls[0]!.id).toBe('abc');
    expect(calls[0]!.function.name).toBe('read_file');
    expect(calls[0]!.function.arguments).toBe('{}');
  });
});
