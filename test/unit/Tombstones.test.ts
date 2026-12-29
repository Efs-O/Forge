/**
 * What this covers: the tombstones — keys Forge REMOVED but still parses, so a
 * stale config fails or warns with a named reason instead of sitting inert in
 * the owner's file reading as if it still configured something. The audit found
 * them carrying no end date, which makes each one a permanent tax on every
 * reader of the schema. This table gives every leftover a `deleteAfter` version,
 * and the test fails the moment `package.json` reaches it, naming the leftover
 * and its row to delete together.
 *
 * Versions compare NUMERICALLY through `compareSemver` (the one comparer in the
 * repo), never as strings: `'0.17.246' >= '0.17.30'` is false as text and true
 * as a version, so a string compare would retire a tombstone years late.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { compareSemver } from '../../src/vscode/staleBuild';

const repoRoot = path.resolve(__dirname, '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
  version: string;
};

/** How a removed key still reaches the owner. */
type TombstoneKind =
  /** A Zod refine refuses the key at config load. */
  | 'refuse'
  /** Config loads, and a toast says the key does nothing. */
  | 'warn'
  /** Code still reads the old key so a downgraded build's stored data survives. */
  | 'migration';

interface TombstoneRow {
  /** The config (or memento) key Forge no longer acts on. */
  key: string;
  kind: TombstoneKind;
  /** Repo-relative file holding the leftover. */
  site: string;
  /** The release the behaviour went away: quoted from the code comment where
   *  one says, otherwise the first release tag containing the removal commit.
   *  Release tags are sparse below v0.17.132, so a tag-derived value is the
   *  earliest tagged release that could carry it, not the exact one. */
  removedIn: string;
  /** Delete the leftover AND this row once `package.json` reaches this version. */
  deleteAfter: string;
}

const TOMBSTONES: readonly TombstoneRow[] = [
  {
    key: 'approval_stand_in',
    kind: 'refuse',
    site: 'src/config/permissionsSchema.ts',
    removedIn: '0.17.117',
    deleteAfter: '1.0.0',
  },
  {
    key: 'xai',
    kind: 'refuse',
    site: 'src/config/schemaShared.ts',
    removedIn: '0.17.207',
    deleteAfter: '1.0.0',
  },
  {
    key: 'brave',
    kind: 'refuse',
    site: 'src/config/searchSchema.ts',
    removedIn: '0.17.132',
    deleteAfter: '1.0.0',
  },
  {
    key: 'cloud_workers',
    kind: 'warn',
    site: 'src/config/ConfigLoader.ts',
    removedIn: '0.13.3',
    deleteAfter: '1.0.0',
  },
  {
    key: 'shell_scripts',
    kind: 'warn',
    site: 'src/config/ConfigLoader.ts',
    removedIn: '0.17.51',
    deleteAfter: '1.0.0',
  },
  {
    key: 'SESSION_KEY_V1',
    kind: 'migration',
    site: 'src/sidebar/conversation/openConversationsPersistence.ts',
    removedIn: '0.17.51',
    deleteAfter: '1.0.0',
  },
];

/** True once `version` has reached `deleteAfter`.
 *
 *  `compareSemver` answers `undefined` when a side is not a version at all
 *  (`'v1.0.0'`, `'1.0'`), and that is THROWN rather than read as "not expired":
 *  this table is a gate, not an auto-deleter, so an unparseable version cannot
 *  delete anything — it can only switch the gate off and let every leftover live
 *  forever with CI green. A typo has to fail loud, not disarm. */
function isReached(version: string, deleteAfter: string): boolean {
  const order = compareSemver(version, deleteAfter);
  if (order === undefined) {
    throw new Error(
      `tombstone gate: cannot compare version '${version}' with ` +
        `deleteAfter '${deleteAfter}'; both must be X.Y.Z`,
    );
  }
  return order >= 0;
}

/** The rows whose `deleteAfter` `version` has reached. */
function expired<T extends { deleteAfter: string }>(rows: readonly T[], version: string): T[] {
  return rows.filter((row) => isReached(version, row.deleteAfter));
}

/** One line per row, so a failure names the key and says what to delete. */
function describeDue(rows: readonly TombstoneRow[]): string[] {
  return rows.map(
    (row) =>
      `${row.key} (${row.kind}, removed in ${row.removedIn}, delete after ${row.deleteAfter}): ` +
      `delete the leftover in ${row.site} and this row in test/unit/Tombstones.test.ts`,
  );
}

describe('expired()', () => {
  it('compares numerically, not as strings', () => {
    // A string compare answers this the wrong way, which is why the case is pinned.
    expect('0.17.246' >= '0.17.30').toBe(false);
    expect(expired([{ deleteAfter: '0.17.30' }], '0.17.246')).toEqual([{ deleteAfter: '0.17.30' }]);
  });

  it('does not fire before deleteAfter', () => {
    expect(expired([{ deleteAfter: '1.0.0' }], '0.17.246')).toEqual([]);
  });

  it('fires exactly at deleteAfter', () => {
    expect(expired([{ deleteAfter: '1.0.0' }], '1.0.0')).toEqual([{ deleteAfter: '1.0.0' }]);
  });

  it('throws instead of disarming the gate when a side is not a version', () => {
    // Measured before writing this, not guessed: compareSemver answers undefined
    // for 'not-a-version', '1.0' and 'v1.0.0' (its regex needs three plain
    // numeric segments), while '1.0.0-dev' parses. So both inputs here really do
    // reach the throw, and a row typed 'v1.0.0' or '1.0' fails CI at once.
    expect(() => expired([{ deleteAfter: '1.0.0' }], 'not-a-version')).toThrow(/not-a-version/);
    expect(() => expired([{ deleteAfter: '1.0' }], '1.0.0')).toThrow(/'1\.0'/u);
  });
});

describe('the tombstone table', () => {
  it('has no expired row for the version in package.json', () => {
    // Compared as lines, not as rows: the diff then names the key and says
    // which two things to delete.
    expect(describeDue(expired(TOMBSTONES, pkg.version))).toEqual([]);
  });

  it('carries versions that parse, so a typo cannot disarm the gate', () => {
    // A row whose deleteAfter compareSemver cannot read is a dead gate that reads
    // as green, so pin comparability directly rather than trusting isReached to
    // notice. package.json is asserted on its own first: a broken shipped version
    // should blame itself, not every row in the table.
    expect(
      typeof compareSemver(pkg.version, '1.0.0'),
      `package.json version '${pkg.version}' is not a version`,
    ).toBe('number');
    for (const row of TOMBSTONES) {
      expect(
        typeof compareSemver(pkg.version, row.deleteAfter),
        `${row.key}: deleteAfter '${row.deleteAfter}' is not a version`,
      ).toBe('number');
    }
  });

  it('names a site that still holds the key, so a row cannot outlive its code', () => {
    for (const row of TOMBSTONES) {
      const file = path.join(repoRoot, row.site);
      expect(fs.existsSync(file), `${row.key}: site file is gone, delete its row here`).toBe(true);
      expect(
        fs.readFileSync(file, 'utf8'),
        `${row.key} no longer appears in ${row.site}: delete the row here`,
      ).toContain(row.key);
    }
  });
});
