/**
 * The live decode speed from llama.cpp's `/slots`: per-slot `n_decoded` deltas over the
 * seconds between two reads. Time is passed in (`nowMs`), so nothing here waits.
 */
import { describe, expect, it } from 'vitest';
import { createLlamaDecodeRate } from '../../src/monitor/llamaDecodeRate';
import type { SlotStats } from '../../src/monitor/monitorTypes';

/** A `/slots` reading: each entry is [slot id, state, decoded count]. */
function slotsOf(...rows: Array<[number, 'processing' | 'idle', number | null]>): SlotStats {
  return {
    active: rows.filter(([, state]) => state === 'processing').length,
    total: rows.length,
    slots: rows.map(([id, state, decoded]) => ({
      id,
      state,
      used: null,
      size: 262144,
      decoded,
    })),
  };
}

describe('llama decode speed from /slots', () => {
  it('is null on the first read, whatever the slots are doing', () => {
    const rate = createLlamaDecodeRate();
    expect(rate.next(slotsOf([0, 'processing', 100]), 1_000)).toBeNull();
  });

  it('is the tokens added since the last read over the seconds between them', () => {
    const rate = createLlamaDecodeRate();
    rate.next(slotsOf([0, 'processing', 100], [1, 'processing', 40]), 1_000);
    // Slot 0 added 50, slot 1 added 10, over two seconds: 30 tokens a second.
    expect(rate.next(slotsOf([0, 'processing', 150], [1, 'processing', 50]), 3_000)).toBe(30);
  });

  it('counts a fallen count as a new task: the whole new count is new', () => {
    const rate = createLlamaDecodeRate();
    rate.next(slotsOf([0, 'processing', 500]), 1_000);
    // The slot started a new task and has 20 tokens now, over one second.
    expect(rate.next(slotsOf([0, 'processing', 20]), 2_000)).toBe(20);
  });

  it('counts a slot that appears for the first time from zero', () => {
    const rate = createLlamaDecodeRate();
    rate.next(slotsOf([0, 'processing', 10]), 1_000);
    expect(rate.next(slotsOf([0, 'processing', 10], [1, 'processing', 8]), 2_000)).toBe(8);
  });

  it('is null when no slot is processing', () => {
    const rate = createLlamaDecodeRate();
    rate.next(slotsOf([0, 'processing', 100]), 1_000);
    expect(rate.next(slotsOf([0, 'idle', 100]), 2_000)).toBeNull();
    expect(rate.next(slotsOf([0, 'idle', 0], [1, 'idle', null]), 3_000)).toBeNull();
  });

  it('reads a processing slot with no count as no speed reading', () => {
    const rate = createLlamaDecodeRate();
    rate.next(slotsOf([0, 'processing', null]), 1_000);
    expect(rate.next(slotsOf([0, 'processing', null]), 2_000)).toBe(0);
  });

  it('starts again after a reset, and after a read with no slots', () => {
    const rate = createLlamaDecodeRate();
    rate.next(slotsOf([0, 'processing', 100]), 1_000);
    rate.reset();
    expect(rate.next(slotsOf([0, 'processing', 150]), 2_000)).toBeNull();
    rate.next(undefined, 3_000);
    expect(rate.next(slotsOf([0, 'processing', 200]), 4_000)).toBeNull();
  });
});
