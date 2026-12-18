import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { retryGrepCommand } from '../../src/tools/shellGrepRetry';
import { removeTreeWhenFree } from '../support/removeTempTree';

/**
 * The Git Bash `grep` abort recovery (plan 2026-12-18 rev 5, Fix 1). The
 * transformer rewrites a read-only bash line so each retryable `grep`
 * invocation carries ONE `grep -E -e 'p1|p2|…'`; these are its unit cases.
 */
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-grep-retry-'));
  fs.writeFileSync(path.join(root, 'd.txt'), 'alpha\nbeta\n');
  fs.writeFileSync(path.join(root, 'pats.txt'), 'alpha\nbeta\n');
});
afterEach(async () => {
  await removeTreeWhenFree(root);
});

const rewrite = (command: string): string | null => retryGrepCommand(command, root);

describe('retryGrepCommand: merging pattern sources', () => {
  it('merges an -e pair into one -E -e alternation, keeping the other flags and the file', () => {
    expect(rewrite('grep -i -e alpha -e beta d.txt')).toBe("grep -i -E -e 'alpha|beta' d.txt");
  });

  it('inlines a -f file into the alternation', () => {
    expect(rewrite('grep -i -f pats.txt d.txt')).toBe("grep -i -E -e 'alpha|beta' d.txt");
    expect(rewrite('grep -i -fpats.txt d.txt')).toBe("grep -i -E -e 'alpha|beta' d.txt");
  });

  it('drops a -F matcher (and reads --fixed-strings as -F)', () => {
    expect(rewrite('grep -i -F alpha d.txt')).toBe("grep -i -E -e 'alpha' d.txt");
    expect(rewrite('grep -i --fixed-strings alpha d.txt')).toBe("grep -i -E -e 'alpha' d.txt");
    expect(rewrite('grep -iF alpha d.txt')).toBe("grep -i -E -e 'alpha' d.txt");
  });

  it('skips an option value so -A 3 contributes no pattern', () => {
    expect(rewrite('grep -i -A 3 -e alpha -e beta d.txt')).toBe(
      "grep -i -A 3 -E -e 'alpha|beta' d.txt",
    );
  });

  it('parses --regexp, --regexp=, --file, --file=, attached -e/-f and -A3', () => {
    expect(rewrite('grep -i --regexp alpha --regexp beta d.txt')).toBe(
      "grep -i -E -e 'alpha|beta' d.txt",
    );
    expect(rewrite('grep -i --regexp=alpha --regexp=beta d.txt')).toBe(
      "grep -i -E -e 'alpha|beta' d.txt",
    );
    expect(rewrite('grep -i --file pats.txt d.txt')).toBe("grep -i -E -e 'alpha|beta' d.txt");
    expect(rewrite('grep -i --file=pats.txt d.txt')).toBe("grep -i -E -e 'alpha|beta' d.txt");
    expect(rewrite('grep -i -ealpha -ebeta d.txt')).toBe("grep -i -E -e 'alpha|beta' d.txt");
    expect(rewrite('grep -i -A3 -e alpha -e beta d.txt')).toBe(
      "grep -i -A3 -E -e 'alpha|beta' d.txt",
    );
  });

  it('treats a bare positional as a pattern only without -e/--regexp/-f/--file', () => {
    // Without a pattern option the first positional is the pattern; with one,
    // every positional is a file (so `grep -i --regexp alpha d.txt` keeps d.txt).
    expect(rewrite('grep -i --regexp alpha d.txt')).toBeNull();
    expect(rewrite('grep -i -F alpha d.txt')).toContain("'alpha'");
    // `grep -i alpha beta`: two positionals, no pattern option — alpha is the
    // pattern and beta a file, but there is only one source and no -F, so the
    // abort is not expected: nothing to merge.
    expect(rewrite('grep -i alpha beta d.txt')).toBeNull();
  });

  it('finds a path-qualified grep by its basename', () => {
    expect(rewrite('/usr/bin/grep -i -e a -e b d.txt')).toBe("/usr/bin/grep -i -E -e 'a|b' d.txt");
    expect(rewrite('cat d.txt | /usr/bin/grep -i -e a -e b')).toBe(
      "cat d.txt | /usr/bin/grep -i -E -e 'a|b'",
    );
  });

  it('merges a retryable grep inside a pipeline with allowlisted readers', () => {
    expect(rewrite('ls | grep -i -e a -e b')).toBe("ls | grep -i -E -e 'a|b'");
    expect(rewrite('grep -i -e a -e b d.txt | head -3')).toBe(
      "grep -i -E -e 'a|b' d.txt | head -3",
    );
    expect(rewrite('grep -i -e a -e b d.txt | wc -l')).toBe("grep -i -E -e 'a|b' d.txt | wc -l");
  });

  it('merges each of two retryable greps in one line, per invocation', () => {
    expect(rewrite('grep -i -e a -e b d.txt | grep -i -e c -e d')).toBe(
      "grep -i -E -e 'a|b' d.txt | grep -i -E -e 'c|d'",
    );
  });

  it('keeps a file operand after the merged pattern and keeps `--` after the injected flags', () => {
    expect(rewrite('grep -i -e a -e b d.txt e.txt')).toBe("grep -i -E -e 'a|b' d.txt e.txt");
    expect(rewrite('grep -i -e a -e b -- d.txt')).toBe("grep -i -E -e 'a|b' -- d.txt");
  });

  it('treats --color/--colour as a plain switch: a separate always is a file operand', () => {
    // GNU grep takes --color's value only attached (`--color=WHEN`), so a
    // separate `always` is a searched file and the rewrite must keep it.
    expect(rewrite('grep -i --color always -e alpha -e beta c.txt')).toBe(
      "grep -i --color -E -e 'alpha|beta' always c.txt",
    );
    expect(rewrite('grep -i --colour always -e alpha -e beta c.txt')).toBe(
      "grep -i --colour -E -e 'alpha|beta' always c.txt",
    );
    expect(rewrite('grep -i -e alpha -e beta --color=always c.txt')).toBe(
      "grep -i --color=always -E -e 'alpha|beta' c.txt",
    );
  });
});

describe('retryGrepCommand: refusals (null means keep the original behaviour)', () => {
  it('returns null when the -f file holds an empty line', () => {
    fs.writeFileSync(path.join(root, 'blank.txt'), 'alpha\n\nbeta\n');
    expect(rewrite('grep -i -f blank.txt d.txt')).toBeNull();
  });

  it('returns null when the -f file is unreadable, empty, a folder or oversized', () => {
    expect(rewrite('grep -i -f missing.txt d.txt')).toBeNull();
    expect(rewrite('grep -i -f missing.txt')).toBeNull();
    fs.writeFileSync(path.join(root, 'empty.txt'), '');
    expect(rewrite('grep -i -f empty.txt d.txt')).toBeNull();
    fs.mkdirSync(path.join(root, 'folder.txt'));
    expect(rewrite('grep -i -f folder.txt d.txt')).toBeNull();
    fs.writeFileSync(path.join(root, 'big.txt'), 'x\n'.repeat(80_000));
    expect(rewrite('grep -i -f big.txt d.txt')).toBeNull();
  });

  it('returns null when a pattern carries a regex or shell metacharacter', () => {
    expect(rewrite("grep -i -e 'a|b' -e c d.txt")).toBeNull();
    expect(rewrite('grep -i -e alpha -e "b b" d.txt')).toBeNull();
    expect(rewrite('grep -i -e alpha -e "a.b" d.txt')).toBeNull();
    expect(rewrite('grep -i -e alpha -e "a=b" d.txt')).toBeNull();
  });

  it.each([
    'awk -f side.awk | grep -i -e a -e b',
    'awk --file=s.awk | grep -i -e a -e b',
    'awk -i s.awk | grep -i -e a -e b',
    'sed -f 1p | grep -i -e a -e b',
    'file -C -m m.magic | grep -i -e a -e b',
    'find . -name x | grep -i -e a -e b',
    'rg foo | grep -i -e a -e b',
    'xargs echo | grep -i -e a -e b',
    'python -c "print(1)" | grep -i -e a -e b',
    'grep -i -e a -e b | awk {print}',
  ])('returns null when a non-grep stage is off the reader allowlist: %s', (command) => {
    expect(rewrite(command)).toBeNull();
  });

  it.each([
    'sort -o out | grep -i -e a -e b',
    'sort -oout | grep -i -e a -e b',
    'sort --output out | grep -i -e a -e b',
    'sort --output=out | grep -i -e a -e b',
    'sort --compress-program=gzip | grep -i -e a -e b',
    'sort --compress-program gzip | grep -i -e a -e b',
    'sort -T /tmp | grep -i -e a -e b',
    'sort --temporary-directory=/tmp | grep -i -e a -e b',
  ])('returns null when sort carries a writer option: %s', (command) => {
    expect(rewrite(command)).toBeNull();
  });

  it('allows a sort that only reads (its value options are not writer flags)', () => {
    expect(rewrite('sort -k1 -t: | grep -i -e a -e b')).toBe("sort -k1 -t: | grep -i -E -e 'a|b'");
  });

  it('returns null when there is no aborting shape to merge (rewrite equals original)', () => {
    expect(rewrite('grep -i a d.txt')).toBeNull();
    expect(rewrite('ls')).toBeNull();
    expect(rewrite('grep -e a -e b d.txt')).toBeNull();
    expect(rewrite('ls | head -3')).toBeNull();
  });

  it('returns null for a redirect, a substitution, or an unknown option', () => {
    expect(rewrite('grep -i -e a -e b d.txt > out.txt')).toBeNull();
    expect(rewrite('grep -i -e a -e b $(cat d.txt)')).toBeNull();
    expect(rewrite('grep -i -e a -e b `cat d.txt`')).toBeNull();
    expect(rewrite('grep -i -e a -e b --unknown x d.txt')).toBeNull();
    expect(rewrite("grep -i -e 'alpha' -e 'beta'")).toBe("grep -i -E -e 'alpha|beta'");
    // an unterminated quote cannot be rebuilt soundly
    expect(rewrite("grep -i -e alpha -e 'beta d.txt")).toBeNull();
  });
});
