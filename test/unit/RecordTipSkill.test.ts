/**
 * The shipped `record-tip` skill is the only route by which a tip gets recorded:
 * agents no longer add lines to a tips table on their own, so the procedure that
 * used to live in the prompt intro (search first, one line, wrong → happened →
 * right, which section, the Forge-tool shape) has to live somewhere a user can
 * read and a CI can pin. This is that pin: the whole file, byte for byte.
 *
 * `ShippedSkills.test.ts` already walks `resources/skills/` and refuses a folder
 * whose frontmatter does not parse or whose `name` is not the folder name, so
 * those checks are not repeated here. What is pinned here is the wording: an edit
 * that quietly brings automatic recording back ("record any mistake you hit")
 * fails this test instead of a chat.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

const SKILL_FILE = path.resolve(
  __dirname,
  '..',
  '..',
  'resources',
  'skills',
  'record-tip',
  'SKILL.md',
);

const EXPECTED_SKILL_MD =
  [
    '---',
    'name: record-tip',
    "description: Record a mistake as one line in the project's tips table (docs/CODING_TIPS.md). Load only when the user asks you to record a tip.",
    '---',
    '',
    '# record-tip',
    '',
    "Forge injects `docs/CODING_TIPS.md` (this project's tips) and the shipped tips",
    'table into every prompt. Agents do not record tips on their own; use this skill',
    'only when the user asks for a tip to be recorded.',
    '',
    '## Steps',
    '',
    '1. Search both tables in your prompt for the tool name and for a phrase from the',
    '   error. If a line already covers the mistake, sharpen that line with the exact',
    '   syntax that failed instead of adding a second one. The write tool refuses a',
    '   line the table already has.',
    '2. Write one line, at most 300 characters:',
    "   `what I wrote → what happened → what to write instead`, with the error's first",
    '   words copied exactly.',
    '3. Put it under the matching heading. The headings are exactly `## SEARCH`,',
    '   `## RUN`, `## GIT`, `## EDIT`, `## TEST`, `## PATHS`, `## FORENSICS` and, for a',
    "   mistake with a Forge tool, `## FORGE_TOOLS` (that line starts with the tool's",
    '   name and ` · `: `` 1. `read_file` · … ``). Number it after the last line in its',
    '   section. Create `docs/CODING_TIPS.md` with a `# Coding tips` title if it does',
    '   not exist.',
    '4. Name the change in your final answer, so the user sees what was added.',
    '',
    'A line that reads like general advice rather than exact syntax does not belong',
    'here. When the code later refuses the mistake, delete the line.',
  ].join('\n') + '\n';

describe('resources/skills/record-tip/SKILL.md', () => {
  it('is the recording procedure, byte for byte', () => {
    expect(fs.readFileSync(SKILL_FILE, 'utf8')).toBe(EXPECTED_SKILL_MD);
  });

  it('names exactly the sections the shipped tips table has', () => {
    // An agent following step 3 writes the heading it was told, so a section named
    // there that no table carries is a section nobody reads: the skill and the
    // shipped table have to list the same ones, in the same set.
    const shippedTable = fs.readFileSync(
      path.resolve(__dirname, '..', '..', 'resources', 'tips', 'CODING_TIPS.md'),
      'utf8',
    );
    const tableSections = [...shippedTable.matchAll(/^## ([A-Z][A-Z_]+)$/gm)].map(
      (match) => match[1]!,
    );
    const skillSections = [
      ...fs.readFileSync(SKILL_FILE, 'utf8').matchAll(/## ([A-Z][A-Z_]+)\b/g),
    ].map((match) => match[1]!);
    expect([...new Set(skillSections)].sort()).toEqual([...tableSections].sort());
  });
});
