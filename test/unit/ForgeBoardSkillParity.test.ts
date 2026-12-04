/**
 * The board protocol ships twice: once under `resources/agent-skills/forge-board/`
 * for the CLI agents (Claude Code, Codex, Copilot, Antigravity), and once under
 * `resources/skills/forge-board/references/` for Forge's own model, which reads
 * skills through `load_skill` and never sees the CLI folder. The owner wants both
 * kinds of agent to answer a consent round and a lane report the same way, so the
 * rule set is one text in two homes.
 *
 * Two homes is where text drifts, so the copies are pinned to be the same bytes:
 * `AgentSkillInstall.test.ts` keeps the CLI half installing with its bus token
 * filled, and this keeps the two halves saying the same thing. A one-sided edit
 * fails here instead of quietly giving a Forge chat a different protocol from the
 * CLI agent it is arguing with.
 *
 * The Forge half also has to stay tool-neutral: a Forge chat posts with the
 * `board_post` tool, has no `forge.sh`, and has no wait tool, so the text it reads
 * must not name the CLI client or the bus folder token — a path the Forge side has
 * no shell command for.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CLI_PROTOCOL = path.join(
  REPO_ROOT,
  'resources',
  'agent-skills',
  'forge-board',
  'BOARD_PROTOCOL.md',
);
const SKILL_PROTOCOL = path.join(
  REPO_ROOT,
  'resources',
  'skills',
  'forge-board',
  'references',
  'BOARD_PROTOCOL.md',
);
const SKILL_MANIFEST = path.join(
  REPO_ROOT,
  'resources',
  'skills',
  'forge-board',
  'SKILL.md',
);

/** The bus folder token the CLI installer substitutes; never valid for a Forge chat. */
const BUS_TOKEN = '__FORGE_BUS_DIR__';

describe('the forge-board protocol, shipped to both agent kinds', () => {
  it('is one text: the skill copy equals the CLI copy byte for byte', () => {
    const cliCopy = fs.readFileSync(CLI_PROTOCOL, 'utf8');
    const forgeCopy = fs.readFileSync(SKILL_PROTOCOL, 'utf8');
    expect(forgeCopy).toBe(cliCopy);
  });

  it('names no bus folder in either copy', () => {
    expect(fs.readFileSync(CLI_PROTOCOL, 'utf8')).not.toContain(BUS_TOKEN);
    expect(fs.readFileSync(SKILL_PROTOCOL, 'utf8')).not.toContain(BUS_TOKEN);
  });

  it('ships the Forge SKILL.md without the CLI client or its bus folder', () => {
    const skill = fs.readFileSync(SKILL_MANIFEST, 'utf8');
    expect(skill).not.toContain(BUS_TOKEN);
    expect(skill).not.toContain('forge.sh');
    // The pointer that makes the copy above worth shipping: the body has to name
    // the file `load_skill` lists, or the rules never reach the agent that loaded
    // the skill.
    expect(skill).toContain('references/BOARD_PROTOCOL.md');
  });
});
