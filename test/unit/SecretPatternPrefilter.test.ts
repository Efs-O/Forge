import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SECRET_PATTERNS,
  expandUserTokens,
  globToRegExp,
  literalRunsOf,
  normalizePathForMatch,
  secretPatternMatcher,
} from '../../src/tools/secretPaths';

/**
 * The matcher runs a glob's literal runs before its regex. The runs must be a superset
 * test: any path the regex matches must contain every run, or the prefilter would hide
 * a secret. Each default pattern is checked against a sample path it matches.
 */
const HOME = 'C:/Users/someone';
const PLATFORM = 'win32' as const;

/** A path the pattern matches: wildcards become `x`, `~` becomes the home folder. */
function sampleOf(pattern: string): string {
  return pattern.replace(/\*+|\?/gu, 'x').replace(/^~(?=\/)/u, HOME);
}

describe('the literal-run prefilter is a superset of the full glob', () => {
  it.each([...DEFAULT_SECRET_PATTERNS])(
    '%s: every path it matches contains each run',
    (pattern) => {
      const glob = normalizePathForMatch(expandUserTokens(pattern, HOME), PLATFORM);
      const regex = globToRegExp(glob);
      const sample = normalizePathForMatch(sampleOf(pattern), PLATFORM);
      // The sample is a real match for the full regex, so the superset claim is tested.
      expect(regex.test(sample)).toBe(true);
      for (const run of literalRunsOf(glob)) expect(sample.includes(run)).toBe(true);
    },
  );

  it.each([...DEFAULT_SECRET_PATTERNS])('%s: the prefilter is active (yields runs)', (pattern) => {
    // A future pattern with no literal text would give no runs, and the regex would run
    // on every file. This row fails on that, so the cost is noticed when it is added.
    const glob = normalizePathForMatch(expandUserTokens(pattern, HOME), PLATFORM);
    expect(literalRunsOf(glob).length).toBeGreaterThan(0);
  });

  it('a non-matching path is still rejected by the full matcher', () => {
    const matcher = secretPatternMatcher(DEFAULT_SECRET_PATTERNS, {
      home: HOME,
      platform: PLATFORM,
    });
    expect(matcher(`${HOME}/notes/readme.md`)).toBeUndefined();
    expect(matcher(`${HOME}/app/.env`)).toBe('**/.env');
  });

  it('brackets and braces with no closed form leave no runs, so the regex decides', () => {
    expect(literalRunsOf('a[bc')).toEqual([]);
    expect(literalRunsOf('*.{pem,key}')).toEqual(['.']);
    expect(literalRunsOf('id_rsa[0-9]*')).toEqual(['id_rsa']);
  });
});
