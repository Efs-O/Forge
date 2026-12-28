/**
 * The live decode speed of a llama.cpp engine, from its `/slots` reply.
 *
 * The Prometheus `predicted_tokens_seconds` is a bucket that resets on each read and
 * moves only when a request ends, so the Monitor's speed sat at a stale value between
 * requests. Each slot's own `n_decoded` count rises while the slot generates, so the
 * speed is the tokens every slot added since the last read, over the seconds between
 * the reads. This file owns that delta state and nothing else.
 */
import type { SlotStats } from './monitorTypes';

export interface LlamaDecodeRate {
  /** The decode speed (tokens per second) since the previous read, or null when no slot
   *  is processing or this is the first read. `slots` undefined (no `/slots` answer)
   *  forgets the counts, so the next read starts again. */
  next(slots: SlotStats | undefined, nowMs: number): number | null;
  /** Forget every count: the shown model changed, so its tasks start from nothing. */
  reset(): void;
}

export function createLlamaDecodeRate(): LlamaDecodeRate {
  /** The `n_decoded` count of each slot at the previous read, by slot id. */
  let counts = new Map<number, number>();
  /** When the previous read happened, or undefined before the first one. */
  let readAt: number | undefined;

  return {
    next(slots, nowMs) {
      const previousCounts = counts;
      const previousAt = readAt;
      counts = new Map();
      readAt = undefined;
      if (!slots) return null;
      readAt = nowMs;
      let added = 0;
      for (const slot of slots.slots) {
        if (slot.decoded === null) continue;
        counts.set(slot.id, slot.decoded);
        // The count fell: the slot began a new task, so every token it has now is new.
        const before = previousCounts.get(slot.id) ?? 0;
        added += slot.decoded >= before ? slot.decoded - before : slot.decoded;
      }
      const processing = slots.slots.some((slot) => slot.state === 'processing');
      if (previousAt === undefined || !processing) return null;
      const seconds = (nowMs - previousAt) / 1000;
      return seconds > 0 ? added / seconds : null;
    },
    reset() {
      counts = new Map();
      readAt = undefined;
    },
  };
}
