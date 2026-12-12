/**
 * The job-file builders, checked field by field. The plan's CI-enforceable row:
 * an ACE render that knows nothing about tempo, key or time signature must send
 * ACE's own "automatic" values (`null` / `""` / `""`) — never a Forge-chosen
 * default like the old 120 / "B Major" / "4", which silently overrode the model.
 */
import { describe, expect, it } from 'vitest';
import { aceBlock } from '../../src/tools/media/mediaJobFile';

const ENGINE = { root: '/ace-root', checkpoints: '/ace-checkpoints' };

describe('aceBlock tempo, key and time signature', () => {
  it('sends automatic values when nothing is known', () => {
    const block = aceBlock(ENGINE, '/ws', {});
    expect(block.bpm).toBeNull();
    expect(block.keyscale).toBe('');
    expect(block.timesignature).toBe('');
  });

  it('passes through exactly what the caller knows', () => {
    const block = aceBlock(ENGINE, '/ws', {
      bpm: 136,
      keyscale: 'C minor',
      timesignature: '4',
    });
    expect(block.bpm).toBe(136);
    expect(block.keyscale).toBe('C minor');
    expect(block.timesignature).toBe('4');
  });

  it('keeps a known tempo automatic when only that one is known, and the reverse', () => {
    const tempoOnly = aceBlock(ENGINE, '/ws', { bpm: 75 });
    expect(tempoOnly.bpm).toBe(75);
    expect(tempoOnly.keyscale).toBe('');
    expect(tempoOnly.timesignature).toBe('');
    const keyOnly = aceBlock(ENGINE, '/ws', { keyscale: 'F# minor' });
    expect(keyOnly.bpm).toBeNull();
    expect(keyOnly.keyscale).toBe('F# minor');
  });
});
