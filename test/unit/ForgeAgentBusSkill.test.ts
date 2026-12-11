/**
 * `resources/agent-skills/forge-agent-bus/SKILL.md` (phase 3 of
 * `docs/plans/AGENT_SKILLS_PLAN.md`) is the bus how-to — the verb list, identity,
 * accepted-vs-answered, the Windows Git Bash rule, the cross-machine bridge —
 * moved out of the workspace agent note on 2026-12-01, so a CLI agent pays for it
 * only when it actually intends to message Forge.
 *
 * Both halves are pinned with `toBe`, not `toContain`:
 *
 * - The skill body equals, byte for byte, lines 12-101 of the note as of commit
 *   65e0b718 — the last commit where the note carried them — stored in
 *   `test/fixtures/instruction-baselines/forgeAgentBusSkill.md`, plus the
 *   "Start a lane on a given model" section added on 2026-12-03. Rewording either
 *   side has to be a deliberate edit of that fixture.
 * - The note no longer carries that text and does carry the one paragraph that
 *   replaced it, so the pointer and the payload cannot drift apart unnoticed.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { AGENT_NOTE_TEMPLATE } from '../../src/agentMesh/bus/agentMeshNote';

const root = path.resolve(__dirname, '..', '..');
const skill = fs.readFileSync(
  path.join(root, 'resources', 'agent-skills', 'forge-agent-bus', 'SKILL.md'),
  'utf8',
);
const expectedBody = fs.readFileSync(
  path.join(__dirname, '..', 'fixtures', 'instruction-baselines', 'forgeAgentBusSkill.md'),
  'utf8',
);

const POINTER = '- To message Forge or another agent, load the `forge-agent-bus` skill first.';

/** Everything after the closing frontmatter fence, exactly as the file holds it. */
function bodyAfterFrontmatter(text: string): string {
  const lines = text.split('\n');
  expect(lines[0]).toBe('---');
  const close = lines.indexOf('---', 1);
  expect(close, 'SKILL.md has no closed frontmatter fence').toBeGreaterThan(0);
  return lines.slice(close + 1).join('\n');
}

describe('resources/agent-skills/forge-agent-bus/SKILL.md', () => {
  it('is the pinned baseline (note lines 12-101 plus the lane-start recipe), byte for byte', () => {
    expect(bodyAfterFrontmatter(skill)).toBe(expectedBody);
    expect(expectedBody.startsWith('# Forge agent bus\n\n')).toBe(true);
    expect(expectedBody.endsWith('read-only discovery never retries a task.\n')).toBe(true);
  });

  it('carries exactly the frontmatter the CLI agent catalogs read', () => {
    const close = skill.indexOf('\n---\n', 3);
    expect(close).toBeGreaterThan(0);
    expect(skill.slice(0, close + 5)).toBe(
      '---\n' +
        'name: forge-agent-bus\n' +
        'description: Message or ask Forge, a Forge chat, forge.sh, or another agent ' +
        "(Codex, Copilot, Claude) through Forge's agent mesh - verbs, identity, verdicts, Windows Git Bash.\n" +
        '---\n',
    );
  });

  it('keeps the install tokens, which the install fills and this file cannot', () => {
    expect(skill).toContain('__FORGE_BUS_DIR__/README.md');
    expect(skill).toContain('__FORGE_BUS_DIR__/forge.sh');
  });

  it('left the workspace note: the moved text is gone, the pointer is there', () => {
    expect(AGENT_NOTE_TEMPLATE).not.toContain('**Identity, not a name.**');
    expect(AGENT_NOTE_TEMPLATE).not.toContain('**Read before first use:**');
    expect(AGENT_NOTE_TEMPLATE).not.toContain('## Cross-machine agent bridge');
    // The note is now a few lines that point here and at the other two guides;
    // none of the bus text it used to carry survived the move.
    expect(AGENT_NOTE_TEMPLATE).toContain(POINTER);
    expect(AGENT_NOTE_TEMPLATE).not.toContain('__FORGE_BUS_DIR__');
    expect(AGENT_NOTE_TEMPLATE).not.toContain('forge.sh');
    expect(AGENT_NOTE_TEMPLATE).not.toContain('Do not guess a verb');
  });
});
