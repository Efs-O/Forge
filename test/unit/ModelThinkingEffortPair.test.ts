import { describe, expect, it } from 'vitest';
import { ForgeConfigSchema } from '../../src/config/schema';

/** A config with one entry (plus any entry fields) and optional top-level `groups`, `defaults`, `profiles`. */
function parseConfig(entry: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return ForgeConfigSchema.safeParse({
    active_model: 'qwen',
    models: [
      {
        name: 'qwen',
        provider: 'openai-compatible',
        endpoint: 'http://127.0.0.1:8092',
        ...entry,
      },
    ],
    ...extra,
  });
}

function parseModel(entry: Record<string, unknown>) {
  return parseConfig(entry);
}

function refusalMessages(parsed: ReturnType<typeof parseConfig>): string[] {
  return parsed.success ? [] : parsed.error.issues.map((issue) => issue.message);
}

describe('model entry: think: true with reasoning_effort: none', () => {
  it('refuses the entry at load and names it with both settings to drop', () => {
    const parsed = parseModel({ think: true, reasoning_effort: 'none' });
    expect(parsed.success).toBe(false);
    const messages = refusalMessages(parsed);
    expect(messages).toEqual([
      expect.stringContaining('model "qwen" resolves to think: true with reasoning_effort: none'),
    ]);
    expect(messages[0]).toContain('which Strata refuses');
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

describe('model entry: the pair resolved from groups, defaults and profiles', () => {
  it('refuses think: true from a group when the entry sets reasoning_effort: none', () => {
    const parsed = parseConfig(
      { group: 'thinkers', reasoning_effort: 'none' },
      { groups: { thinkers: { think: true } } },
    );
    expect(refusalMessages(parsed)).toEqual([expect.stringContaining('model "qwen" resolves to')]);
  });

  it('refuses reasoning_effort: none from a group when the entry sets think: true', () => {
    const parsed = parseConfig(
      { groups: ['quiet'], think: true },
      { groups: { quiet: { reasoning_effort: 'none' } } },
    );
    expect(refusalMessages(parsed)).toEqual([expect.stringContaining('model "qwen" resolves to')]);
  });

  it('lets the entry override a group pair with its own real effort', () => {
    const parsed = parseConfig(
      { group: 'thinkers', reasoning_effort: 'high' },
      { groups: { thinkers: { think: true, reasoning_effort: 'none' } } },
    );
    expect(parsed.success).toBe(true);
  });

  it('refuses think: true inherited from defaults when the entry sets reasoning_effort: none', () => {
    const parsed = parseConfig({ reasoning_effort: 'none' }, { defaults: { think: true } });
    expect(refusalMessages(parsed)).toEqual([expect.stringContaining('model "qwen" resolves to')]);
  });

  it('refuses reasoning_effort: none inherited from defaults when the entry sets think: true', () => {
    const parsed = parseConfig({ think: true }, { defaults: { reasoning_effort: 'none' } });
    expect(refusalMessages(parsed)).toEqual([expect.stringContaining('model "qwen" resolves to')]);
  });

  it('refuses a profile that makes the pair and names the profile', () => {
    const parsed = parseConfig(
      { think: true, reasoning_effort: 'high' },
      { profiles: { 'no-effort': { reasoning_effort: 'none' } } },
    );
    expect(refusalMessages(parsed)).toEqual([
      expect.stringContaining('model "qwen" with profile "no-effort" resolves to'),
    ]);
  });

  it('skips a profile the entry is not offered', () => {
    const parsed = parseConfig(
      { think: true, reasoning_effort: 'high', profiles: ['thinking'] },
      { profiles: { 'no-effort': { reasoning_effort: 'none' } } },
    );
    expect(parsed.success).toBe(true);
  });

  it('accepts a profile that overrides the group pair to a valid one', () => {
    const parsed = parseConfig(
      { group: 'thinkers', reasoning_effort: 'high' },
      {
        groups: { thinkers: { think: true } },
        profiles: { quiet: { think: false, reasoning_effort: 'none' } },
      },
    );
    expect(parsed.success).toBe(true);
  });
});
