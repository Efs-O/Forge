/**
 * The feature pipeline ships twice: once under `resources/agent-skills/` for the CLI
 * agents (Claude Code, Codex, Copilot, Antigravity), and once under
 * `resources/skills/` for Forge's own chats, which read skills through `load_skill`
 * and never see the CLI folder. The owner wants both kinds of agent to run a feature
 * the same way, so the nine stages are one text in two homes and only the verbs
 * differ.
 *
 * Two homes is where text drifts, so the stage bodies are pinned to be the same
 * bytes, and the ban lists below are applied per file, not folder-wide:
 *
 * - the shared body must stay tool-neutral, because both kinds of agent read it;
 * - the CLI manifest keeps `forge.sh` and the bus folder token on purpose — those
 *   two bans never apply to it;
 * - the Forge manifest must never carry them, or a chat is told to run a script its
 *   shell refuses;
 * - and the Forge manifest may only name tools that are actually registered, since
 *   a skill that points at a retired tool sends a chat hunting for one.
 *
 * Each manifest also has to name the path to its own body: `load_skill` returns the
 * manifest only, so a body no text points at is stages that never reach the agent
 * that loaded the skill.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CLI_BODY = path.join(
  REPO_ROOT,
  'resources',
  'agent-skills',
  'forge-feature-pipeline',
  'PIPELINE.md',
);
const SKILL_BODY = path.join(
  REPO_ROOT,
  'resources',
  'skills',
  'forge-feature-pipeline',
  'references',
  'PIPELINE.md',
);
const CLI_MANIFEST = path.join(
  REPO_ROOT,
  'resources',
  'agent-skills',
  'forge-feature-pipeline',
  'SKILL.md',
);
const SKILL_MANIFEST = path.join(
  REPO_ROOT,
  'resources',
  'skills',
  'forge-feature-pipeline',
  'SKILL.md',
);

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

/** Machine- and repo-specific text that would make the shared body read as this
 *  PC's, on an install that has none of it. */
const PORTABILITY_BANS = ['N:/', 'n:/', 'Strata', 'Maya', 'Co-Authored-By', '~/.claude'] as const;

/** `C:\`, `d:/` and the like: a drive-absolute path names the machine it was
 *  written on. `https://` would match too, so the body carries no URL either. */
const DRIVE_ABSOLUTE = /[A-Za-z]:[/\\]/u;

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

describe('the feature pipeline, shipped to both agent kinds', () => {
  it('is one text: the skill body equals the CLI body byte for byte', () => {
    expect(read(SKILL_BODY)).toBe(read(CLI_BODY));
  });

  it('says in both copies that the push is the only consent gate', () => {
    // Stage 2 ends with the rule that a review verdict starts the lanes: a
    // coordinator that re-asks at every stage stalls a feature the owner already
    // agreed to. Pinned here so a one-sided edit cannot drop it from one reader.
    for (const body of [CLI_BODY, SKILL_BODY]) {
      expect(read(body), path.relative(REPO_ROOT, body)).toContain(
        'the only consent gate is the push',
      );
    }
  });

  it('keeps stage 1 as the two-part check it always was', () => {
    // The split into body and manifest nearly lost half of it: the old CLI
    // manifest opened stage 1 with `git status` AND the session list, and the body
    // kept only the sessions. A lane that plans before reading the working tree
    // overwrites whatever another session left uncommitted.
    for (const body of [CLI_BODY, SKILL_BODY]) {
      const text = collapsed(read(body));
      expect(text, path.relative(REPO_ROOT, body)).toContain(
        'Check the working tree (`git status`) and list the sessions running',
      );
      expect(text, path.relative(REPO_ROOT, body)).toContain(
        'never touch a file another session owns',
      );
    }
  });

  it('keeps stage 9 consent in both bodies', () => {
    // The one consent gate the pipeline has. Stage 2 now says nothing else waits
    // for a go, so if this sentence goes the body reads as "push when you are
    // done" — the mistake the repo's own push rule exists to stop.
    for (const body of [CLI_BODY, SKILL_BODY]) {
      expect(collapsed(read(body)), path.relative(REPO_ROOT, body)).toContain(
        'Push only when the owner asks in their own words — never inferred from "do it", "go", or a commit/build request.',
      );
    }
  });

  it('keeps this machine and this repo out of both bodies', () => {
    for (const body of [CLI_BODY, SKILL_BODY]) {
      const text = read(body);
      for (const ban of PORTABILITY_BANS) {
        expect(text, `${path.relative(REPO_ROOT, body)} names ${ban}`).not.toContain(ban);
      }
      expect(DRIVE_ABSOLUTE.test(text), `${path.relative(REPO_ROOT, body)} has a drive path`).toBe(
        false,
      );
    }
  });

  it('ships the body and the Forge half without the CLI client or its bus folder', () => {
    for (const file of [CLI_BODY, SKILL_BODY, SKILL_MANIFEST]) {
      const text = read(file);
      expect(text, `${path.relative(REPO_ROOT, file)} runs a script`).not.toContain('forge.sh');
      expect(text, `${path.relative(REPO_ROOT, file)} still carries the token`).not.toContain(
        BUS_TOKEN,
      );
    }
  });

  it('ships the body and the CLI half without any Forge tool name', () => {
    for (const file of [CLI_BODY, SKILL_BODY, CLI_MANIFEST]) {
      const text = read(file);
      for (const tool of FORGE_TOOLS) {
        expect(text, `${path.relative(REPO_ROOT, file)} names ${tool}`).not.toContain(tool);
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

  it('points each manifest at the body that holds its stages', () => {
    // `load_skill` returns the manifest only, so the pointer is the one thing that
    // makes the shared body reachable. The CLI copy sits beside its manifest; the
    // Forge copy is under `references/`.
    // The pointer sentence, not just the file name: the CLI manifest names
    // `PIPELINE.md` in two more places, so a manifest that only mentions it in
    // passing would pass a name check while leaving the stages unreachable.
    expect(read(CLI_MANIFEST)).toContain('read `PIPELINE.md` in this folder');
    expect(read(SKILL_MANIFEST)).toContain('read `references/PIPELINE.md` in this skill');
    expect(fs.existsSync(CLI_BODY), 'the CLI body is missing').toBe(true);
    expect(fs.existsSync(SKILL_BODY), 'the Forge body is missing').toBe(true);
  });

  it('keeps the CLI manifest carrying the bus token the installer fills', () => {
    // The ban above is only half the rule: the CLI half must still name the bus
    // client by path, or the installer has nothing to substitute and the agent gets
    // a pointer to a script it cannot find.
    const text = read(CLI_MANIFEST);
    expect(text).toContain(BUS_TOKEN);
    expect(text).toContain('forge.sh');
  });

  it('writes out every degrade case the Forge half can meet', () => {
    const text = read(SKILL_MANIFEST);
    // Phrases from the "When a tool is off" bullets only. The tool list above
    // names `steer` and `ask_agent` too, so a bare tool name passes whether or not
    // the bullet that says what to do without them is still there.
    for (const rule of [
      '`new` is off', // ask the user to open each lane chat
      'Stage 3 isolation cannot be automated', // and the worktree goes manual with it
      '`steer` is off', // use `send` instead
      'No `ask_agent`', // a fresh Forge chat reviews and validates
      'skills.enabled: false', // skills off: nothing loads
      'Developer: Reload Window', // never reload your own window
      'end your turn', // no blocking wait on a lane
    ]) {
      expect(text, `the Forge manifest is missing the rule for ${rule}`).toContain(rule);
    }
  });
});
