/**
 * `browser.viewport` (plan Phase 3a): the launch size an owner writes by hand.
 * These are the cheapest CI-enforceable rows of the plan's state ledger — the
 * default and the bounds — so a size that would render a page no tool can read,
 * or a capture past the screenshot cap, is refused at config validation rather
 * than at launch.
 */
import { describe, expect, it } from 'vitest';
import {
  BrowserConfigSchema,
  DEFAULT_BROWSER_CHANNEL,
  DEFAULT_BROWSER_VIEWPORT,
} from '../../src/config/browserSchema';

const VIEWPORT = (width: number, height: number) => ({ viewport: { width, height } });

/** Parse a config that must be refused, and hand back the issue that refused it. */
function firstIssue(input: unknown) {
  const result = BrowserConfigSchema.safeParse(input);
  if (result.success) throw new Error(`expected ${JSON.stringify(input)} to be refused`);
  const issue = result.error.issues[0];
  if (!issue) throw new Error('expected a validation issue');
  return issue;
}

describe('browser.viewport defaults and bounds', () => {
  it('fills in 1920×1080 when the config says nothing', () => {
    const parsed = BrowserConfigSchema.parse({});
    if (!parsed) throw new Error('expected an object for a `{}` config');

    expect(parsed.viewport).toEqual({ width: 1920, height: 1080 });
    // One owner for the default: the schema default IS the exported constant.
    expect(parsed.viewport).toEqual(DEFAULT_BROWSER_VIEWPORT);
    expect(parsed.channel).toBe(DEFAULT_BROWSER_CHANNEL);
  });

  it('stays absent when the whole block is absent', () => {
    // `BrowserConfigSchema` is itself optional, so a reader that has no
    // `browser:` key falls back through `?? DEFAULT_BROWSER_VIEWPORT`.
    expect(BrowserConfigSchema.parse(undefined)).toBeUndefined();
  });

  it('accepts the boundary sizes', () => {
    expect(BrowserConfigSchema.parse(VIEWPORT(320, 240))?.viewport).toEqual({
      width: 320,
      height: 240,
    });
    expect(BrowserConfigSchema.parse(VIEWPORT(3840, 2160))?.viewport).toEqual({
      width: 3840,
      height: 2160,
    });
  });

  it('refuses a width one past each bound, and names it', () => {
    expect(firstIssue(VIEWPORT(319, 1080)).path).toEqual(['viewport', 'width']);
    expect(firstIssue(VIEWPORT(3841, 1080)).path).toEqual(['viewport', 'width']);
  });

  it('refuses a height one past each bound, and names it', () => {
    expect(firstIssue(VIEWPORT(1920, 239)).path).toEqual(['viewport', 'height']);
    expect(firstIssue(VIEWPORT(1920, 2161)).path).toEqual(['viewport', 'height']);
  });

  it('refuses a fractional size, which no viewport can have', () => {
    expect(firstIssue(VIEWPORT(1920.5, 1080)).path).toEqual(['viewport', 'width']);
  });

  it('takes an owner-written size for a session', () => {
    expect(BrowserConfigSchema.parse(VIEWPORT(1366, 768))?.viewport).toEqual({
      width: 1366,
      height: 768,
    });
  });
});
