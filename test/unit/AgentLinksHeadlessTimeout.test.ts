import { describe, expect, it } from 'vitest';
import { AgentLinksConfigSchema } from '../../src/config/agentBusSchema';

describe('agent_links.headless_timeout_ms', () => {
  it('defaults to 45 minutes', () => {
    expect(AgentLinksConfigSchema.parse({}).headless_timeout_ms).toBe(2_700_000);
  });

  it('accepts a positive integer', () => {
    expect(
      AgentLinksConfigSchema.parse({ headless_timeout_ms: 1_234_000 }).headless_timeout_ms,
    ).toBe(1_234_000);
  });

  it.each([0, -1, 1.5])('rejects %s', (value) => {
    expect(AgentLinksConfigSchema.safeParse({ headless_timeout_ms: value }).success).toBe(false);
  });

  // The same 12-hour ceiling `agent_bus.cli_timeout_ms` carries (plan §3.1): a
  // longer value reads as a typo, and a relay that never ends holds its CLI and
  // its window slot for it.
  it('accepts the 12-hour ceiling', () => {
    expect(
      AgentLinksConfigSchema.parse({ headless_timeout_ms: 43_200_000 }).headless_timeout_ms,
    ).toBe(43_200_000);
  });

  it('rejects a value past the ceiling', () => {
    expect(AgentLinksConfigSchema.safeParse({ headless_timeout_ms: 43_200_001 }).success).toBe(
      false,
    );
  });
});
