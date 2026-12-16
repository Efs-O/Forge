/**
 * The board protocol ships once: `resources/skills/forge-board/references/BOARD_PROTOCOL.md`
 * is the only copy in git. A Forge chat reads it through `load_skill`, and
 * `src/agentMesh/bus/agentSkillInstall.ts` hoists that top-level `*.md` into the
 * installed CLI skill folder, where the CLI manifest's pointer to `BOARD_PROTOCOL.md`
 * in its own folder resolves. There used to be a second copy checked in under
 * `resources/agent-skills/forge-board/`, and every edit had to be made in both files,
 * so this test now guards the single copy and the absence of the duplicate.
 *
 * What did not change is the harder half: one text still has to serve both readers. It
 * has to stay tool-neutral, and it must not name the CLI client or the bus folder
 * token — a Forge chat posts with the `board_post` tool, has no `forge.sh`, and has no
 * wait tool, so a path the Forge side has no shell command for is a rule it cannot
 * follow. `AgentSkillInstall.test.ts` keeps the CLI half installing with its bus token
 * filled and the body at its folder root.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
/** The one copy of the protocol, read by a Forge chat and hoisted for a CLI agent. */
const PROTOCOL = path.join(
  REPO_ROOT,
  'resources',
  'skills',
  'forge-board',
  'references',
  'BOARD_PROTOCOL.md',
);
/** Where the duplicate used to sit; the installer recreates it at install time. */
const OLD_DUPLICATE = path.join(
  REPO_ROOT,
  'resources',
  'agent-skills',
  'forge-board',
  'BOARD_PROTOCOL.md',
);
const CLI_MANIFEST = path.join(REPO_ROOT, 'resources', 'agent-skills', 'forge-board', 'SKILL.md');
const SKILL_MANIFEST = path.join(REPO_ROOT, 'resources', 'skills', 'forge-board', 'SKILL.md');

/** The bus folder token the CLI installer substitutes; never valid for a Forge chat. */
const BUS_TOKEN = '__FORGE_BUS_DIR__';

const read = (file: string): string => fs.readFileSync(file, 'utf8');

/** Line wraps carry no meaning here, so collapse them: a pinned sentence then
 *  survives a reflow of the prose instead of failing on where the newline sits. */
const collapsed = (text: string): string => text.replace(/\s+/g, ' ');

describe('the forge-board protocol, shipped to both agent kinds', () => {
  it('ships one copy: the CLI duplicate is gone, so an edit cannot land in one file only', () => {
    expect(fs.existsSync(PROTOCOL), 'the canonical protocol is missing').toBe(true);
    expect(
      fs.existsSync(OLD_DUPLICATE),
      'the duplicate under resources/agent-skills/ is back',
    ).toBe(false);
  });

  it('names no bus folder in the protocol', () => {
    expect(read(PROTOCOL)).not.toContain(BUS_TOKEN);
  });

  it('points each manifest at the body its own reader can reach', () => {
    // `load_skill` returns the manifest only, so the pointer is the one thing that
    // makes the body reachable. A Forge chat reads it under `references/`; a CLI
    // agent reads the copy `agentSkillInstall.ts` hoists beside its manifest, so the
    // CLI pointer has to name the bare file name, not the source path.
    expect(collapsed(read(SKILL_MANIFEST))).toContain('references/BOARD_PROTOCOL.md');
    expect(collapsed(read(CLI_MANIFEST))).toContain('read `BOARD_PROTOCOL.md` in this folder');
  });

  it('ships the Forge SKILL.md without the CLI client or its bus folder', () => {
    const skill = read(SKILL_MANIFEST);
    expect(skill).not.toContain(BUS_TOKEN);
    expect(skill).not.toContain('forge.sh');
  });

  it('holds the coordination notice section', () => {
    // Shared steps (CI, packaging, release) get a board notice before they run,
    // so the protocol must carry the rule that a notice is not a consent round.
    expect(read(PROTOCOL)).toContain('## Coordination notice');
    expect(collapsed(read(PROTOCOL))).toContain('a notice is not a consent round');
  });
});
