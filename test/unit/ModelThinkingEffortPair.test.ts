import { describe, expect, it } from 'vitest';
import { ForgeConfigSchema } from '../../src/config/schema';

function parseModel(entry: Record<string, unknown>) {
  return ForgeConfigSchema.safeParse({
    active_model: 'qwen',
    models: [
      { name: 'qwen', provider: 'openai-compatible', endpoint: 'http://127.0.0.1:8092', ...entry },
    ],
  });
}

describe('model entry: think: true with reasoning_effort: none', () => {
  it('refuses the entry at load and names it with both settings to drop', () => {
    const parsed = parseModel({ think: true, reasoning_effort: 'none' });
    expect(parsed.success).toBe(false);
    const messages = parsed.success ? [] : parsed.error.issues.map((issue) => issue.message);
    expect(messages).toEqual([
      expect.stringContaining('model "qwen" sets think: true with reasoning_effort: none'),
    ]);
    expect(messages[0]).toContain('Drop one of the two settings');
  });

  it('points the error at the reasoning_effort field of that entry', () => {
    const parsed = parseModel({ think: true, reasoning_effort: 'none' });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues[0]?.path).toEqual(['models', 0, 'reasoning_effort']);
  });

  it('accepts the pair when either setting is dropped or the effort is real', () => {
    expect(parseModel({ think: true, reasoning_effort: 'high' }).success).toBe(true);
    expect(parseModel({ think: true }).success).toBe(true);
    expect(parseModel({ think: false, reasoning_effort: 'none' }).success).toBe(true);
    expect(parseModel({ reasoning_effort: 'none' }).success).toBe(true);
  });
});
