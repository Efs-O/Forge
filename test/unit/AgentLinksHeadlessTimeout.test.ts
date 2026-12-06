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
});
