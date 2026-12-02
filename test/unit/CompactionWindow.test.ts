import { describe, expect, it } from 'vitest';
import {
  applyCompactionWindow,
  retainLiveMemoryKeys,
  SUMMARY_PREAMBLE,
} from '../../src/sidebar/compaction/compactionWindow';
import type { ChatMessage } from '../../src/llm/types';

const transcript = (): ChatMessage[] => [
  { role: 'user', content: 'first question' },
  { role: 'assistant', content: 'first answer' },
  { role: 'user', content: 'second question' },
  { role: 'assistant', content: 'second answer' },
];

describe('applyCompactionWindow', () => {
  it('filters forgotten keys from a persisted snapshot before the next model request', () => {
    const restored = {
      summary: 'State: done. Next: continue.',
      fromIndex: 1,
      memoryKeys: ['removed', 'kept'],
    };
    const clean = retainLiveMemoryKeys(restored, ['kept']);
    const output = applyCompactionWindow([{ role: 'user', content: 'old' }], clean);
    expect(output[1]?.content).toContain('kept');
    expect(output[1]?.content).not.toContain('removed');
    expect(clean?.memoryKeys).toEqual(['kept']);
  });

  it('renders shed memory-key count as a list_memories note, not as a recall key', () => {
    const output = applyCompactionWindow([{ role: 'user', content: 'old' }], {
      summary: 'State: done. Next: continue.',
      fromIndex: 1,
      memoryKeys: ['__forge_omitted_memory_keys__:35', 'recent-a', 'recent-b'],
    });
    const assistant = String(output[1]?.content);
    expect(assistant).toContain('35 more memory keys exist; list them with `list_memories`.');
    expect(assistant).toContain('recent-a, recent-b');
    expect(assistant).not.toContain('__forge_omitted_memory_keys__');
    expect(assistant).not.toContain('Call `recall` with a key');
  });
  it('points resumed agents at search for stored pre-compaction conversation text', () => {
    expect(SUMMARY_PREAMBLE).toContain(
      'Earlier conversation text is still stored; use `read_tool_result` with `query` to search it.',
    );
    expect(SUMMARY_PREAMBLE).toContain('using Reference for concrete data it needs');
  });

  it('returns the transcript untouched when nothing is compacted', () => {
    const msgs = transcript();
    expect(applyCompactionWindow(msgs, undefined)).toEqual(msgs);
  });

  // The whole point: the model sees less, the stored transcript is not altered.
  it('sends summary + tail without mutating the input', () => {
    const msgs = transcript();
    const before = JSON.parse(JSON.stringify(msgs)) as ChatMessage[];

    const out = applyCompactionWindow(msgs, { summary: 'we did X', fromIndex: 2 });

    expect(out).toEqual([
      { role: 'user', content: SUMMARY_PREAMBLE },
      { role: 'assistant', content: 'we did X' },
      { role: 'user', content: 'second question' },
      { role: 'assistant', content: 'second answer' },
    ]);
    expect(msgs).toEqual(before);
  });

  it('compacting everything still leaves a usable two-message context', () => {
    const msgs = transcript();
    expect(applyCompactionWindow(msgs, { summary: 's', fromIndex: msgs.length })).toEqual([
      { role: 'user', content: SUMMARY_PREAMBLE },
      { role: 'assistant', content: 's' },
    ]);
  });

  // A tool result whose tool_calls turn was cut away references a tool_call_id
  // the model never saw, which providers reject.
  it('drops tool results orphaned by the cut', () => {
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: null, tool_calls: [] as never },
      { role: 'tool', content: 'orphaned result', tool_call_id: 'call_1' },
      { role: 'tool', content: 'also orphaned', tool_call_id: 'call_2' },
      { role: 'assistant', content: 'done' },
    ];
    const out = applyCompactionWindow(msgs, { summary: 's', fromIndex: 2 });
    expect(out.some((m) => m.role === 'tool')).toBe(false);
    expect(out[out.length - 1]).toEqual({ role: 'assistant', content: 'done' });
  });

  it('clamps an out-of-range cut point', () => {
    const msgs = transcript();
    expect(applyCompactionWindow(msgs, { summary: 's', fromIndex: 999 })).toHaveLength(2);
    expect(applyCompactionWindow(msgs, { summary: 's', fromIndex: -5 })).toHaveLength(
      msgs.length + 2,
    );
  });

  it('carries the agent’s own last words into the replacement context', () => {
    const out = applyCompactionWindow(transcript(), {
      summary: 'we did X',
      fromIndex: 4,
      lastReply: 'Command is pasted — press Enter.',
    });

    const assistant = out.find((m) => m.role === 'assistant');
    expect(assistant?.content).toContain('Command is pasted — press Enter.');
    // Last in the block, closest to the resumed turn.
    expect(String(assistant?.content).indexOf('we did X')).toBeLessThan(
      String(assistant?.content).indexOf('Command is pasted'),
    );
  });

  it('adds nothing when no last reply was recorded', () => {
    const out = applyCompactionWindow(transcript(), { summary: 'we did X', fromIndex: 4 });

    expect(out.find((m) => m.role === 'assistant')?.content).toBe('we did X');
  });
});
