/**
 * `forge-local-agents` ships one text to two kinds of agent, the way
 * `forge-feature-pipeline` does. The rules live once, at
 * `resources/skills/forge-local-agents/references/LOCAL_AGENTS.md`, which a Forge chat
 * reads through `load_skill`; `src/agentMesh/bus/agentSkillInstall.ts` hoists that
 * top-level `*.md` into the installed CLI skill folder, where the CLI manifest's
 * pointer to `LOCAL_AGENTS.md` in its own folder resolves. A second copy used to be
 * checked in under `resources/agent-skills/`, and every rule edit had to be made in
 * both files, so this test now guards the single copy and the absence of the
 * duplicate — the rules are one text and only the verbs differ.
 *
 * One text still has to serve both kinds of agent, so the ban lists are applied per
 * file, not folder-wide:
 *
 * - the shared body must stay tool-neutral, because both kinds of agent read it —
 *   no `forge.sh` and no Forge tool name, and no CLI flag either, since a chat has
 *   no `--folder` to pass;
 * - the CLI manifest keeps `forge.sh` and the bus folder token on purpose — those
 *   two bans never apply to it;
 * - the Forge manifest must never carry them, or a chat is told to run a script its
 *   shell refuses;
 * - and the Forge manifest may only name tools that are actually registered, since
 *   a skill that points at a retired tool sends a chat hunting for one.
 *
 * The rules this lane added to the body (the inventory report's ADD-1 to ADD-5,
 * plus HOLD-1, the CI-hold rule) are pinned by phrase: they are the general form
 * of rules that were living only in this repository's local files, and a split
 * like this one is exactly where a paragraph goes missing without anyone
 * noticing. HOLD-1 is pinned in the manifests as well, by the clause that says
 * the softer verb is no hold: a rule to hold is useless to a reader who is not
 * told which of its two verbs actually stops a turn.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  discoverSkills,
  MAX_SKILL_DESCRIPTION_CHARS,
  parseSkillManifest,
} from '../../src/skills/discover';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
/** The one copy of the rules in git: read by a Forge chat, hoisted for a CLI agent. */
const SKILL_BODY = path.join(
  REPO_ROOT,
  'resources',
  'skills',
  'forge-local-agents',
  'references',
  'LOCAL_AGENTS.md',
);
/** Where the duplicate used to sit; the installer recreates it at install time. */
const OLD_DUPLICATE = path.join(
  REPO_ROOT,
  'resources',
  'agent-skills',
  'forge-local-agents',
  'LOCAL_AGENTS.md',
);
const CLI_MANIFEST = path.join(
  REPO_ROOT,
  'resources',
  'agent-skills',
  'forge-local-agents',
  'SKILL.md',
);
const SKILL_MANIFEST = path.join(
  REPO_ROOT,
  'resources',
  'skills',
  'forge-local-agents',
  'SKILL.md',
);
const SKILLS_ROOT = path.join(REPO_ROOT, 'resources', 'skills');

/** The bus folder token the CLI installer substitutes; never valid for a Forge chat. */
const BUS_TOKEN = '__FORGE_BUS_DIR__';

/** Forge's own tool names: a CLI agent has none of them, and the shared body must
 *  not send either kind of agent looking for one. */
const FORGE_TOOLS = [
  'message_chat',
  'ask_agent',
  'board_post',
  'board_read',
  'notify_user',
  'load_skill',
] as const;

/** The CLI client's own flags. The body is read by a Forge chat too, which has no
 *  such flags — its manifest maps each action to `message_chat` arguments instead.
 *  `--force` is left alone: that one is a `git` flag the body needs. */
const CLI_FLAGS = ['--folder', '--new', 'say <your-name>'] as const;

/** Machine- and repo-specific text that would make the shared body read as this
 *  PC's, on an install that has none of it. */
const PORTABILITY_BANS = ['N:/', 'n:/', 'Strata', 'Maya', 'Co-Authored-By', '~/.claude'] as const;

/** `C:\`, `d:/` and the like: a drive-absolute path names the machine it was
 *  written on. `https://` would match too, so the body carries no URL either. */
const DRIVE_ABSOLUTE = /[A-Za-z]:[/\\]/u;

/** The rules added to the body by this lane (inventory report § 8, plus the
 *  CI-hold rule of `CLI_CI_HOLD_RULE_PLAN.md`), each by a phrase that only that
 *  rule's wording carries. `ADD-1` is one sentence with three distinct specifics,
 *  so all three are pinned: dropping one of them is the half-a-runbook mistake the
 *  report's `[R4]` finding is about. `HOLD-1` is the same shape: what a softened
 *  hold is worth, who the hold covers, and what a chat your hold cannot reach is. */
const ADDED_RULES: { id: string; phrases: string[] }[] = [
  {
    id: 'ADD-1',
    phrases: [
      'resolve every conflict and run the tests in a spare worktree',
      'check `git diff --check` before staging',
      'hand the user only the land step',
    ],
  },
  { id: 'ADD-2', phrases: ['or reach past your own worktree'] },
  { id: 'ADD-3', phrases: ['the supervisor merges the branch'] },
  {
    id: 'ADD-4',
    phrases: ['Do not revert, overwrite, fix or clean up another session'],
  },
  {
    id: 'ADD-5',
    phrases: ["A failing test in another session's uncommitted files is theirs"],
  },
  {
    id: 'HOLD-1',
    phrases: ['is no hold at all', 'the hold is for the machine', 'is not held'],
  },
];

const read = (file: string): string => fs.readFileSync(file, 'utf8');

/** Line wraps carry no meaning here, so collapse them: a pinned sentence then
 *  survives a reflow of the prose instead of failing on where the newline sits. */
const collapsed = (text: string): string => text.replace(/\s+/g, ' ');

/** Every tool name the real tool modules register: each definition carries
 *  `name: '<tool>'`, which is what the model is offered. */
function registeredToolNames(): Set<string> {
  const names = new Set<string>();
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(target);
      else if (entry.name.endsWith('.ts')) {
        for (const match of read(target).matchAll(/name:\s*'([a-z_]+)'/gu)) {
          names.add(match[1]!);
        }
      }
    }
  };
  walk(path.join(REPO_ROOT, 'src', 'tools'));
  return names;
}

describe('forge-local-agents, shipped to both agent kinds', () => {
  it('ships one copy: the CLI duplicate is gone, so an edit cannot land in one file only', () => {
    expect(fs.existsSync(SKILL_BODY), 'the canonical rules are missing').toBe(true);
    expect(
      fs.existsSync(OLD_DUPLICATE),
      'the duplicate under resources/agent-skills/ is back',
    ).toBe(false);
  });

  it.each(ADDED_RULES)('keeps $id in the body', ({ id, phrases }) => {
    // Each of these was a rule that only this repository's local instruction files
    // carried. They are here so a later edit that trims the body has to notice it
    // is dropping a rule a user's agent needs, not just shortening a paragraph.
    const text = collapsed(read(SKILL_BODY));
    const file = path.relative(REPO_ROOT, SKILL_BODY);
    for (const phrase of phrases) {
      expect(text, `${id}: "${phrase}" is no longer in ${file}`).toContain(collapsed(phrase));
    }
  });

  it('gives both manifests the same hold verb', () => {
    // The body says a hold has to stop the running turn; a reader told only the
    // rule cannot act on that, because each kind of agent stops a turn with a
    // different verb. So both manifests name the verb, and both say plainly that
    // the softer one is no hold — the exact mistake of the 2026-12-12 incident,
    // where a supervisor that "held" a lane with a message it would read only at
    // its next tool round ran full CI beside a lane that was still editing.
    for (const manifest of [CLI_MANIFEST, SKILL_MANIFEST]) {
      const file = path.relative(REPO_ROOT, manifest);
      const text = collapsed(read(manifest));
      expect(text, `${file} never names the hold verb`).toContain(
        '"hold a chat before a heavy gate"',
      );
      expect(text, `${file} does not say the softer verb is no hold`).toContain(
        'so it is not a hold',
      );
    }
  });

  it('keeps this machine and this repo out of the body', () => {
    const text = read(SKILL_BODY);
    const file = path.relative(REPO_ROOT, SKILL_BODY);
    for (const ban of PORTABILITY_BANS) {
      expect(text, `${file} names ${ban}`).not.toContain(ban);
    }
    expect(DRIVE_ABSOLUTE.test(text), `${file} has a drive path`).toBe(false);
  });

  it('ships the body and the Forge half without the CLI client or its bus folder', () => {
    for (const file of [SKILL_BODY, SKILL_MANIFEST]) {
      const text = read(file);
      expect(text, `${path.relative(REPO_ROOT, file)} runs a script`).not.toContain('forge.sh');
      expect(text, `${path.relative(REPO_ROOT, file)} still carries the token`).not.toContain(
        BUS_TOKEN,
      );
    }
  });

  it('ships the body and the CLI half without any Forge tool name', () => {
    for (const file of [SKILL_BODY, CLI_MANIFEST]) {
      const text = read(file);
      for (const tool of FORGE_TOOLS) {
        expect(text, `${path.relative(REPO_ROOT, file)} names ${tool}`).not.toContain(tool);
      }
    }
  });

  it('keeps the CLI client flags out of the shared body and the Forge half', () => {
    // The body is what a Forge chat reads, and a chat passes `folder:` to
    // `message_chat`, not `--folder`: a flag in the body is an instruction a chat
    // cannot follow, and the one place both readers agree would stop agreeing.
    for (const file of [SKILL_BODY, SKILL_MANIFEST]) {
      const text = read(file);
      for (const flag of CLI_FLAGS) {
        expect(text, `${path.relative(REPO_ROOT, file)} passes ${flag}`).not.toContain(flag);
      }
    }
  });

  it('names only registered tools in the Forge manifest', () => {
    const registered = registeredToolNames();
    expect(registered.size).toBeGreaterThan(20);
    // Tool names are `snake_case`; the manifest's other backticks hold actions and
    // fields (`list`, `folder`, `action: new`), which are not tools.
    const named = [...read(SKILL_MANIFEST).matchAll(/`([a-z]+(?:_[a-z0-9]+)+)`/gu)].map(
      (match) => match[1]!,
    );
    expect(named.length).toBeGreaterThan(0);
    for (const tool of new Set(named)) {
      expect(registered, `${tool} is not a registered tool`).toContain(tool);
    }
    // The two single-word tools the manifest leans on are checked by name, since
    // the pattern above only catches an underscore in the middle.
    for (const tool of ['wait', 'execution']) {
      expect(read(SKILL_MANIFEST), `${tool} is not mentioned`).toContain(`\`${tool}\``);
      expect(registered, `${tool} is not a registered tool`).toContain(tool);
    }
  });

  it('points each manifest at the body that holds its rules', () => {
    // `load_skill` returns the manifest only, so the pointer is the one thing that
    // makes the shared body reachable. A Forge chat reads it under `references/`;
    // the CLI pointer names the bare file, which is where `agentSkillInstall.ts`
    // hoists it in the installed folder (pinned by `AgentSkillInstall.test.ts`).
    expect(read(CLI_MANIFEST)).toContain('read `LOCAL_AGENTS.md` in this folder');
    expect(read(SKILL_MANIFEST)).toContain('read `references/LOCAL_AGENTS.md` in this skill');
    expect(fs.existsSync(SKILL_BODY), 'the rules are missing').toBe(true);
  });

  it('keeps the CLI manifest carrying the bus token and the bus-skill pointer', () => {
    // The ban above is only half the rule: the CLI half must still name the bus
    // client by path, or the installer has nothing to substitute and the agent gets
    // a pointer to a script it cannot find. The pointer to `forge-agent-bus` moved
    // out of the shared body for the same reason the CLI verbs did: a Forge chat
    // has no such skill to load.
    const text = read(CLI_MANIFEST);
    expect(text).toContain(BUS_TOKEN);
    expect(text).toContain('forge.sh');
    expect(text).toContain('`forge-agent-bus`');
    expect(
      read(SKILL_BODY),
      'the body still points at a skill a Forge chat cannot load',
    ).not.toContain('forge-agent-bus');
  });

  it('keeps the division-of-labour summary the instruction-sync fixture anchors', () => {
    // `test/fixtures/instruction-sync.json` anchors this sentence in the CLI
    // manifest for the `division-of-labour` concern. The same words open the body,
    // so the body still carries the rule; this pins the manifest copy, whose loss
    // would otherwise show up as a sync-test failure with no hint of why.
    expect(read(CLI_MANIFEST)).toContain(
      'reviews stay with you. Advise a Forge chat when it asks.',
    );
  });

  it('writes out every degrade case the Forge half can meet', () => {
    const text = read(SKILL_MANIFEST);
    // Phrases from the "When a tool is off" bullets and the waiting rule only. The
    // tool list above names `ask_agent` too, so a bare tool name passes whether or
    // not the bullet that says what to do without it is still there.
    for (const rule of [
      '`new` is off', // ask the user to open each lane chat
      'Worktree isolation cannot be automated', // and the worktree goes manual with it
      'No `ask_agent`', // the next lane goes to another Forge chat
      'skills.enabled: false', // skills off: nothing loads
      'end your turn', // no blocking wait on a lane
    ]) {
      expect(text, `the Forge manifest is missing the rule for ${rule}`).toContain(rule);
    }
  });

  it('lists both skills in the catalog a Forge chat is shown', () => {
    // The catalog line is how a chat knows the skill exists at all: `load_skill`
    // by name works for a discovered skill, but a chat that never saw the line has
    // no reason to ask. `forge-feature-pipeline` is re-checked here because the
    // same root is what both names are read from.
    const discovered = discoverSkills([{ kind: 'shipped', directory: SKILLS_ROOT }]);
    const names = discovered.skills.map((entry) => entry.name);
    expect(discovered.skipped.map((skip) => `${skip.name}: ${skip.reason}`)).toEqual([]);
    for (const skill of ['forge-local-agents', 'forge-feature-pipeline']) {
      expect(names, `${skill} is not in the Forge catalog`).toContain(skill);
    }
  });

  it('keeps both descriptions inside the catalog character cap', () => {
    // `discover.ts` truncates a longer one, so an over-long description is a
    // catalog line cut off mid-word in front of every chat, not a build failure.
    for (const manifest of [CLI_MANIFEST, SKILL_MANIFEST]) {
      const rel = path.relative(REPO_ROOT, manifest);
      const parsed = parseSkillManifest(read(manifest), 'forge-local-agents');
      expect(parsed.ok, `${rel}: ${parsed.ok ? '' : parsed.reason}`).toBe(true);
      if (!parsed.ok) continue;
      expect(parsed.name).toBe('forge-local-agents');
      expect(parsed.description.length).toBeGreaterThan(0);
      expect(parsed.description.length).toBeLessThanOrEqual(MAX_SKILL_DESCRIPTION_CHARS);
    }
  });
});
