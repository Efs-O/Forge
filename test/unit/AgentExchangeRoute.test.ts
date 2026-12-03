import { describe, expect, it } from 'vitest';
import { mapExchangeState } from '../../src/backend/agentExchangeRoute';
import { TERMINAL_STATES } from '../../src/agentMesh/state/deliveryState';

describe('agent exchange state mapping', () => {
  it('maps every terminal state without reporting it as running', () => {
    for (const state of TERMINAL_STATES) {
      expect(mapExchangeState(state, false)).toBe(state === 'completed' || state === 'recovered' ? 'failed' : 'failed');
    }
  });

  it('requires a retained verdict to report completion', () => {
    expect(mapExchangeState('completed', true)).toBe('completed');
    expect(mapExchangeState('recovered', true)).toBe('completed');
    expect(mapExchangeState(undefined, false)).toBe('running');
  });

  it('refuses unmapped terminal states rather than hiding them as running', () => {
    expect(() => mapExchangeState('future-terminal', false)).toThrow('unmapped terminal exchange state: future-terminal');
  });
});
