import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { renderCatalog } from '../../src/skills/catalog';
import { discoverSkills, MAX_SKILL_DESCRIPTION_CHARS } from '../../src/skills/discover';

interface TriggerFixtureRow {
  request: string;
  skill: string;
  trigger: string;
}

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SHIPPED_SKILLS = path.join(REPO_ROOT, 'resources', 'skills');
const FIXTURE_PATH = path.join(REPO_ROOT, 'test', 'fixtures', 'skill-trigger-words.json');

describe('skills catalog trigger words', () => {
  it('renders shipped skills with every expected trigger substring under the description cap', () => {
    const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as TriggerFixtureRow[];
    const discovered = discoverSkills([{ kind: 'shipped', directory: SHIPPED_SKILLS }]);
    expect(discovered.skipped).toEqual([]);

    const catalog = renderCatalog(undefined, discovered.skills).text;
    const lines = catalog.split('\n').filter((line) => line.startsWith('- ['));
    expect(lines.length).toBe(discovered.skills.length);

    for (const line of lines) {
      const dash = line.indexOf(' — ');
      expect(dash).toBeGreaterThan(-1);
      const summary = line.slice(dash + 3);
      expect(summary.length).toBeLessThanOrEqual(MAX_SKILL_DESCRIPTION_CHARS);
    }

    for (const row of fixture) {
      const line = lines.find((candidate) => candidate.includes(`] ${row.skill} — `));
      expect(line, `missing catalog line for ${row.skill} (request: ${row.request})`).toBeDefined();
      expect(line!.toLowerCase()).toContain(row.trigger.toLowerCase());
    }
  });
});
