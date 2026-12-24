/**
 * The client's verbs have to be named in the two places a reader actually
 * looks, or a session that follows the shipped instruction still cannot use
 * them. `README.md` is the store page; `BUS_README` is the text Forge writes
 * into `~/.forge/agent-bus`, and the optional agent note tells a session to
 * load the `forge-agent-bus` skill, which holds the verb list itself. Surface H
 * of the 2026-10-26 laptop audit found
 * `remote-ask` and `remote-notify` shipped in the client's own usage header
 * and named in neither place, so an agent told to "read the header" learned the
 * words and nothing about what they do, and `forge.sh wait` was in the store
 * page not at all.
 *
 * The expected set is derived at test time from `src/agentMesh/bus/forge.sh`'s
 * leading comment block — exactly the range `usage()` prints — because Forge
 * rewrites that file on every start and a hand-typed list would freeze the
 * count while the client grew.
 *
 * What this asserts, and what it does not: each verb has to appear as a
 * standalone word (`(^|[^A-Za-z0-9-])verb(?![A-Za-z0-9-])`) in both files. A
 * mention counts, inside a code span or not, and that is stated on purpose —
 * the guard's teeth are "add a verb to the header without naming it where
 * readers look and CI goes red", not "prove a paragraph explains it". Whether
 * a paragraph explains it is a human reading the diff.
 *
 * `CLAUDE.md` and `AGENTS.md` are deliberately NOT read here: they are
 * gitignored, so they are absent on a fresh checkout and a CI runner, and a
 * check against them would fail for a reason nobody can fix from the repo.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { BUS_README, CLIENT_SCRIPT } from '../../src/agentMesh/bus/busContent';

const root = path.resolve(__dirname, '..', '..');
/** The `forge-agent-bus` skill. The bus how-to — the verb list, identity, the
 *  Windows Git Bash rule — moved out of the workspace note into this file on
 *  2026-12-01, so every check below that used to read the note for bus wording
 *  reads the skill; the note keeps one line pointing at it. */
const AGENT_BUS_SKILL = fs.readFileSync(
  path.join(root, 'resources', 'agent-skills', 'forge-agent-bus', 'SKILL.md'),
  'utf8',
);

/** The verbs `usage()` prints: the leading comment block up to its first
 *  non-comment line, read at test time because the client is rewritten on
 *  every start. */
function headerVerbs(): string[] {
  const lines = fs
    .readFileSync(path.join(root, 'src', 'agentMesh', 'bus', 'forge.sh'), 'utf8')
    .split('\n')
    .slice(1);
  const found = new Set<string>();
  for (const line of lines) {
    if (!line.startsWith('#')) break;
    const match = /^#\s+forge\.sh ([a-z][a-z-]*)\b/u.exec(line);
    if (match) found.add(match[1] as string);
  }
  return [...found].sort();
}

/** The flags in the usage header, derived from the same printed block. */
function headerFlags(): string[] {
  const lines = fs
    .readFileSync(path.join(root, 'src', 'agentMesh', 'bus', 'forge.sh'), 'utf8')
    .split('\n')
    .slice(1);
  const found = new Set<string>();
  for (const line of lines) {
    if (!line.startsWith('#')) break;
    for (const match of line.matchAll(/--[a-z][a-z0-9-]*/gu)) found.add(match[0]);
  }
  return [...found].sort();
}

/** A verb counts only as its own word: `say` inside `says` is not a mention,
 *  and `read-verdict` must not be matched by a bare `verdict`. */
function namesTheVerb(text: string, verb: string): boolean {
  return new RegExp(`(^|[^A-Za-z0-9-])${verb}(?![A-Za-z0-9-])`, 'u').test(text);
}

function namesTheFlag(text: string, flag: string): boolean {
  return new RegExp(`(^|[^A-Za-z0-9-])${flag}(?![A-Za-z0-9-])`, 'u').test(text);
}

describe('every client verb is named where a reader looks', () => {
  const verbs = headerVerbs();
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');

  it('has a header to derive from, and it is the client itself', () => {
    expect(verbs.length).toBeGreaterThan(10);
    // The three the audit found missing are pinned by name, so a rewrite of
    // the header that silently drops one of them is caught here as well as by
    // the documentation checks below.
    for (const verb of ['wait', 'remote-ask', 'remote-notify', 'board']) {
      expect(verbs, `forge.sh ${verb} is no longer in the usage header`).toContain(verb);
    }
  });

  it('names every one of them in the bus README Forge writes into ~/.forge', () => {
    const missing = verbs.filter((verb) => !namesTheVerb(BUS_README, verb));
    expect(
      missing.map((verb) => `~/.forge/agent-bus/README.md is silent about forge.sh ${verb}`),
    ).toEqual([]);
  });

  it('names every one of them on the store page', () => {
    const missing = verbs.filter((verb) => !namesTheVerb(readme, verb));
    expect(missing.map((verb) => `README.md is silent about forge.sh ${verb}`)).toEqual([]);
  });

  // The `forge-agent-bus` skill is the third place a reader looks: the note
  // Forge writes into a workspace's AGENTS.md / CLAUDE.md no longer carries the
  // verbs, it names the skill, and a session that follows that line loads this
  // file. The laptop audit's F9 finding was that a session with no prior
  // knowledge could not discover the bridge at all. Same rule as the two above —
  // the skill is a shipped constant, so this reads it exactly as written.
  it('names every one of them in the forge-agent-bus skill', () => {
    const missing = verbs.filter((verb) => !namesTheVerb(AGENT_BUS_SKILL, verb));
    expect(
      missing.map((verb) => `the forge-agent-bus skill is silent about forge.sh ${verb}`),
    ).toEqual([]);
  });
});

describe('every client flag is named in the bus README', () => {
  const flags = headerFlags();

  it('derives the say and send-file flags from the printed usage header', () => {
    expect(flags).toEqual([
      '--after',
      '--caption-file',
      '--collect',
      '--folder',
      '--force',
      '--machine',
      '--model',
      '--new',
      '--reopen-claude',
      '--sha256',
      '--since',
      '--target',
      '--to',
      '--to-running',
      '--wait',
    ]);
  });

  it('names every usage-header flag as its own flag in BUS_README', () => {
    const missing = flags.filter((flag) => !namesTheFlag(BUS_README, flag));
    expect(missing.map((flag) => `~/.forge/agent-bus/README.md is silent about ${flag}`)).toEqual(
      [],
    );
  });

  it('explains next-tool-round delivery and steer in the README, client header and bus skill', () => {
    expect(BUS_README).toContain(
      'A `say` to a busy chat is read at its next tool round; its answer',
    );
    expect(CLIENT_SCRIPT).toContain(
      'A say to a busy chat is read at its next tool round; its answer arrives when the turn ends;',
    );
    expect(CLIENT_SCRIPT).toContain('A chat you start with --new runs in Clanker mode');
    expect(AGENT_BUS_SKILL).toContain(
      'A `say` to a busy chat is read at its next tool round; its answer arrives when',
    );
    expect(AGENT_BUS_SKILL).toContain('the turn ends; use `steer` only to stop the current work.');
  });

  it('keeps the bus-skill reload verb exact', () => {
    expect(AGENT_BUS_SKILL.split('\n').find((line) => line.includes('reload <your-name>'))).toBe(
      "- `reload <your-name> --to <chat id or name> [--reopen-claude <sessionId>]`: only when the user says so, reload the VS Code window that holds that chat, so a newly installed VSIX takes effect; it refuses while a turn runs there unless you add `--force`; reopens that idle Claude Code session's tab after the reload; a watcher session must still message it awake.",
    );
  });

  it('documents sessions --folder in the client header, bus README, store page and bus skill', () => {
    const headerLine = CLIENT_SCRIPT.split('\n').find((line) =>
      line.includes('forge.sh sessions '),
    );
    expect(headerLine).toContain('--folder <path>');
    expect(BUS_README).toContain('forge.sh sessions <your-name> [agent] [--folder <path>]');
    expect(AGENT_BUS_SKILL).toContain('sessions <your-name> [agent] [--folder <path>]');
  });

  it('ships the exact Claude reopen explanation in the README', () => {
    const start = BUS_README.indexOf(
      'After a reload the Claude Code extension restores only a session that was',
    );
    const end = BUS_README.indexOf('\nreload goes to the window', start);
    expect(BUS_README.slice(start, end)).toBe(
      'After a reload the Claude Code extension restores only a session that was\n' +
        "mid-turn; an idle session's tab stays closed and no message can reach it.\n" +
        "`--reopen-claude <sessionId>` makes Forge reopen that session's tab in the\n" +
        'reloaded window. Reopening does not wake it: another Claude session (a\n' +
        'watcher in a different window) must then send it a message, for example with\n' +
        'SendMessage once `ListAgents` lists it again. The session id stays the same\n' +
        'across reloads; its peer name and [ref] change.',
    );
  });

  it('detects a header flag removed from the README text', () => {
    const withoutModel = BUS_README.replaceAll('--model', '');
    expect(flags.filter((flag) => !namesTheFlag(withoutModel, flag))).toContain('--model');
  });

  it('explains each say flag, the file caption, and an owner approval wait', () => {
    expect(BUS_README).toContain('The new chat runs in Clanker mode');
    expect(BUS_README).toContain('--model <name>` selects the model');
    expect(BUS_README).toContain('--new` opens and links a second chat');
    expect(BUS_README).toContain('--to <chat id or name>` selects one chat in the window');
    expect(BUS_README).toContain('--to-running` selects the currently running Forge chat');
    expect(BUS_README).toContain('--caption-file <file>');
    expect(BUS_README).toContain('supplies the Telegram caption text');
    expect(BUS_README).toContain(
      'it waits for the owner; `stop` or `steer`\ncancels that approval card.',
    );
  });
});
