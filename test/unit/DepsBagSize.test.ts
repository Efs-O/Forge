/**
 * Dependency bags (clone-ready plan item 6, guard from the owner's
 * "are we covered that we won't face these again"): a bag like
 * `SidebarHostFacadeDeps` was 52 members in one interface, so every seam that
 * needed one member was typed against all 52, and nothing stopped it growing.
 *
 * This is the ratchet. `test/fixtures/deps-bag-ceiling.json` records every
 * exported interface named `*Deps` in `src` with the number of members it
 * declares, plus a `ceiling` equal to the largest of them. Three things fail:
 * a bag above the ceiling, a bag that grew past its recorded count, and a bag
 * that shrank and left its old number behind — the list only goes down.
 *
 * Two choices the ratchet makes, named rather than hidden:
 * - **Declared members only.** `interface X extends A, B {}` counts 0: the
 *   members belong to `A` and `B`, which are themselves capped. A bag built
 *   from 8 role interfaces of 12 is 96 members to a reader and 96 to the
 *   compiler, but no single declaration asks for 96, which is what this guard
 *   is about.
 * - **`*Deps` means the name ends with `Deps`.** `RemoteCommandDepsSource` is
 *   not a bag of this kind and is not counted.
 */
import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '../..');
const srcDir = path.join(root, 'src');
const fixtureFile = path.join(root, 'test', 'fixtures', 'deps-bag-ceiling.json');

/** Every `.ts`/`.tsx` under `dir`, as paths relative to the repo root with `/`. */
function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name))
      out.push(path.relative(root, full).replace(/\\/g, '/'));
  }
  return out;
}

/**
 * The exported interfaces in `text` whose name ends with `Deps`, as
 * `name -> declared member count`. The TypeScript parser does the counting, so
 * a member whose type spans ten lines, a method shorthand, an index signature
 * and a doc comment are all one member, and an `extends` clause adds none.
 */
export function depsBagsInText(fileName: string, text: string): Map<string, number> {
  const found = new Map<string, number>();
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text.endsWith('Deps')) {
      const exported = (node.modifiers ?? []).some(
        (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
      );
      if (exported) found.set(node.name.text, node.members.length);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Every `*Deps` bag in `src` as a `name -> member count` map. */
function allBags(): Map<string, number> {
  const bags = new Map<string, number>();
  for (const rel of sourceFiles(srcDir)) {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    // The parser is only worth its cost for a file that declares one.
    if (!/^export interface \w+Deps\b/mu.test(text)) continue;
    for (const [name, members] of depsBagsInText(rel, text)) {
      const previous = bags.get(name);
      if (previous !== undefined && previous !== members) {
        throw new Error(
          `two exported interfaces named ${name} with different member counts ` +
            `(${previous} and ${members}); rename one`,
        );
      }
      bags.set(name, members);
    }
  }
  return bags;
}

interface CeilingFile {
  ceiling: number;
  bags: Record<string, number>;
}

function readCeiling(): CeilingFile {
  const raw = JSON.parse(fs.readFileSync(fixtureFile, 'utf8')) as CeilingFile;
  if (typeof raw.ceiling !== 'number' || typeof raw.bags !== 'object' || raw.bags === null) {
    throw new Error(`${fixtureFile} must be { ceiling: number, bags: { name: count } }`);
  }
  return raw;
}

const recorded = readCeiling();

describe('dependency bag ratchet (clone-ready plan item 6)', () => {
  it('the ceiling file is sorted, duplicate-free, and states the largest bag', () => {
    const names = Object.keys(recorded.bags);
    expect(names).toEqual([...names].sort());
    expect(new Set(names).size).toBe(names.length);
    expect(recorded.ceiling).toBe(Math.max(...Object.values(recorded.bags)));
  });

  it('counts one member per declaration, not per line, on a sample', () => {
    const sample = `
      export interface SampleDeps {
        a: string;
        b?: () => Promise<void>;
        /** a documented member spanning several lines */
        c: {
          x: number;
          y: number;
        };
        method(arg: string): void;
        [key: string]: unknown;
      }
      interface NotExportedDeps { a: string }
      export interface NotABag { a: string }
      export interface BagSourceDeps extends SampleDeps { a: string }
    `;
    const bags = depsBagsInText('sample.ts', sample);
    expect([...bags.keys()].sort()).toEqual(['BagSourceDeps', 'SampleDeps']);
    expect(bags.get('SampleDeps')).toBe(5);
    // `extends` inherits; it does not declare.
    expect(bags.get('BagSourceDeps')).toBe(1);
  });

  it('no bag exceeds the ceiling', () => {
    const today = allBags();
    const over = [...today]
      .filter(([, members]) => members > recorded.ceiling)
      .sort((a, b) => b[1] - a[1]);
    expect(
      over,
      over.length === 0
        ? ''
        : `Dependency bags over the ceiling of ${recorded.ceiling}: ` +
            `${over.map(([name, members]) => `${name} (${members})`).join(', ')}.\n` +
            'A bag every member of a reader has to scroll is the thing this guards. ' +
            'Group its members into the role interfaces its callers already name, as ' +
            '`hostFacadeDeps.ts` and `agentRoutesDeps.ts` do, and lower ' +
            '`ceiling` in test/fixtures/deps-bag-ceiling.json.',
    ).toEqual([]);
  }, 60_000);

  it('every bag matches its recorded count: a new bag fails, and so does a stale one', () => {
    const today = allBags();
    const grown: string[] = [];
    const shrunk: string[] = [];
    const added: string[] = [];
    for (const [name, members] of today) {
      const before = recorded.bags[name];
      if (before === undefined) added.push(`${name} (${members})`);
      else if (members > before) grown.push(`${name}: ${before} -> ${members}`);
      else if (members < before) shrunk.push(`${name}: ${before} -> ${members}`);
    }
    const removed = Object.keys(recorded.bags).filter((name) => !today.has(name));
    const problems = [
      added.length > 0 ? `new bag(s) with no entry: ${added.join(', ')}` : '',
      grown.length > 0 ? `bag(s) that grew: ${grown.join(', ')}` : '',
      shrunk.length > 0
        ? `bag(s) that shrank, entry still says the old number: ${shrunk.join(', ')}`
        : '',
      removed.length > 0 ? `entry(ies) for a bag no longer in src: ${removed.join(', ')}` : '',
    ].filter((line) => line !== '');
    expect(
      problems,
      problems.length === 0
        ? ''
        : `${problems.join('\n')}\n` +
            'The list only goes down: group the new members into a role interface, the way ' +
            '`hostFacadeDeps.ts` and `agentRoutesDeps.ts` do. Never edit ' +
            'test/fixtures/deps-bag-ceiling.json to pass — it only shrinks: a count comes ' +
            'down when a bag loses members, and an entry is deleted when a bag leaves `src`.',
    ).toEqual([]);
  }, 60_000);
});
