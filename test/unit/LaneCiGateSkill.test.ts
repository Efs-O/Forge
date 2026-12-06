/**
 * The shipped `lane-ci-gate` skill is the only place a lane learns that a gate
 * has to take the machine CI lock, and that a steered lane holds by running a
 * script rather than by doing model work. A shipped skill is copied onto every
 * machine, so the one thing that general version of it can get wrong is a
 * machine-specific path in its text or in its script: that is a pointer to a
 * file a user does not have, and it fails silently for them.
 *
 * `ShippedSkills.test.ts` already walks `resources/skills/` and refuses a folder
 * whose frontmatter does not parse or whose `name` is not the folder name, so
 * those checks are not repeated here beyond the description length, which that
 * file reads back through the loader.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { MAX_SKILL_DESCRIPTION_CHARS, parseSkillManifest } from '../../src/skills/discover';

const SKILL_FOLDER = path.resolve(__dirname, '..', '..', 'resources', 'skills', 'lane-ci-gate');

describe('resources/skills/lane-ci-gate/', () => {
  it('parses with the real loader, name equal to the folder name', () => {
    const parsed = parseSkillManifest(
      fs.readFileSync(path.join(SKILL_FOLDER, 'SKILL.md'), 'utf8'),
      'lane-ci-gate',
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.name).toBe('lane-ci-gate');
    // The catalog carries one line per skill and cuts at this length, and
    // `ShippedSkills.test.ts` compares the catalog text against the file, so a
    // longer description is a skill whose own text no check can match.
    expect(parsed.description.length).toBeLessThanOrEqual(MAX_SKILL_DESCRIPTION_CHARS);
  });

  it('ships the hold script its text tells a steered lane to run', () => {
    const scriptPath = path.join(SKILL_FOLDER, 'scripts', 'wait-ci-free.mjs');
    expect(fs.existsSync(scriptPath), 'scripts/wait-ci-free.mjs missing').toBe(true);
    const script = fs.readFileSync(scriptPath, 'utf8');
    // The two words the skill tells a held chat to act on. Renaming either in the
    // script alone leaves every held lane waiting for a line it never prints.
    expect(script).toContain('STILL HELD');
    expect(script).toContain('go ahead');
    // The repo's own lock location is the one thing a general skill cannot know.
    expect(script).toContain('FORGE_CI_LOCK_PATH');
    expect(script).toContain("'--lock'");
  });

  it('names no machine: no drive letter, no user home, no username', () => {
    const texts = [
      fs.readFileSync(path.join(SKILL_FOLDER, 'SKILL.md'), 'utf8'),
      fs.readFileSync(path.join(SKILL_FOLDER, 'scripts', 'wait-ci-free.mjs'), 'utf8'),
    ];
    for (const text of texts) {
      expect([...text.matchAll(/[A-Za-z]:[\\/]/gu)].map((match) => match[0])).toEqual([]);
      expect(text).not.toMatch(/\/Users\//u);
      expect(text.toLowerCase()).not.toContain('efso');
    }
  });

  it('tells the reader what steering cannot reach', () => {
    const skill = fs.readFileSync(path.join(SKILL_FOLDER, 'SKILL.md'), 'utf8');
    // Both gaps are limits a lane would otherwise assume away: a list that does
    // not reach every window, and a CLI lane that cannot be steered at all.
    expect(skill).toContain('agent bus');
    expect(skill).toContain('codex exec');
  });
});
