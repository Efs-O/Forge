/**
 * The user-wide copy of the agent note (`src/vscode/agentUserNote.ts`): the
 * same marked section, in `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md` and
 * `~/.gemini/config/GEMINI.md`, so a Claude Code, Codex or Antigravity session
 * started outside every Forge workspace still learns it can message, steer and
 * stop a Forge chat.
 *
 * These are the guarantees that make the write safe to offer at all: the two
 * files Forge may create (with their folders) are created when missing, the
 * owner's own lines survive beside the section, a second run changes nothing,
 * and the automatic refresh on a start is replace-only — a file that is missing
 * or holds no section is left byte-for-byte as it is, so running Forge never
 * writes into a home folder.
 *
 * Antigravity's file is the guest, and its rules are pinned here too: Forge
 * writes `~/.gemini/config/GEMINI.md` only when `~/.gemini/config/` is already
 * a folder, and reports `Antigravity not installed` when it is not — absent,
 * or `~/.gemini/` alone from a Gemini CLI install, or `config` being a regular
 * file. Nothing is created under `~/.gemini/`, and Gemini CLI's own
 * `~/.gemini/GEMINI.md` is never read or written.
 *
 * Every home directory here is a temporary folder passed to the functions; the
 * operator's real `~/.claude`, `~/.codex` and `~/.gemini` are never opened.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  AGENT_NOTE_END,
  AGENT_NOTE_START,
  buildAgentMeshNote,
  countAgentMeshSections,
} from '../../src/agentMesh/bus/agentMeshNote';
import {
  noteFilesRegistryPath,
  readNoteFiles,
  recordNoteFiles,
  removeRecordedAgentNotes,
} from '../../src/agentMesh/bus/agentNoteRemoval';
import {
  formatUserNoteCommandMessage,
  installUserNote,
  refreshUserNote,
  userNoteFiles,
} from '../../src/vscode/agentUserNote';

// One text for every copy: the workspace note and these three read identically,
// so the builder takes no facts and nothing can drift between them.
const note = buildAgentMeshNote();
const stale = `${AGENT_NOTE_START}\nthe note an older build wrote\n${AGENT_NOTE_END}`;

const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'user-note-'));
afterAll(() =>
  fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
);
/** One fresh home per test, so "created" means created by this call. */
const freshHome = (name: string): string => fs.mkdtempSync(path.join(runDir, `${name}-`));
const read = (filePath: string): string => fs.readFileSync(filePath, 'utf8');
const statuses = (results: { path: string; status: string }[]): [string, string][] =>
  results.map((result) => [path.basename(result.path), result.status]);
const paths = (home: string): string[] => userNoteFiles(home).map((target) => target.path);
/** Antigravity's target: the file, the folder it must already be in, and
 *  Gemini CLI's own file next door, which Forge must never open. */
const gemini = (home: string) => {
  const target = userNoteFiles(home)[2];
  return {
    path: target.path,
    folder: path.dirname(target.path),
    cliFile: path.join(home, '.gemini', 'GEMINI.md'),
  };
};
/** Why Forge wrote nothing to Antigravity's path — the one reason it gives. */
const NOT_INSTALLED = 'Antigravity not installed';

describe('the three user files', () => {
  it("are Claude Code's, Codex's and Antigravity's, under the home folder it is given", () => {
    expect(userNoteFiles('C:/Users/tester')).toEqual([
      { path: path.join('C:/Users/tester', '.claude', 'CLAUDE.md'), createFolder: true },
      { path: path.join('C:/Users/tester', '.codex', 'AGENTS.md'), createFolder: true },
      {
        path: path.join('C:/Users/tester', '.gemini', 'config', 'GEMINI.md'),
        createFolder: false,
      },
    ]);
  });

  it('creates the two folders Forge may make, and skips Antigravity without its own', () => {
    const home = freshHome('no-antigravity');
    const results = installUserNote(home);
    expect(statuses(results)).toEqual([
      ['CLAUDE.md', 'created'],
      ['AGENTS.md', 'created'],
      ['GEMINI.md', 'skipped'],
    ]);
    expect(results[2]).toEqual({
      path: gemini(home).path,
      status: 'skipped',
      reason: NOT_INSTALLED,
    });
    // R5: the folders Forge owns are still made, so the two files above are not
    // silently lost when a machine has no Antigravity.
    expect(fs.statSync(path.join(home, '.claude')).isDirectory()).toBe(true);
    expect(fs.statSync(path.join(home, '.codex')).isDirectory()).toBe(true);
    // And nothing at all under `~/.gemini/`: not the folder, not a file in it.
    expect(fs.existsSync(path.join(home, '.gemini'))).toBe(false);
  });

  it("all three get the section when Antigravity's folder is already there", () => {
    const home = freshHome('all-three');
    fs.mkdirSync(gemini(home).folder, { recursive: true });
    const results = installUserNote(home);
    expect(statuses(results)).toEqual([
      ['CLAUDE.md', 'created'],
      ['AGENTS.md', 'created'],
      ['GEMINI.md', 'created'],
    ]);
    for (const filePath of paths(home)) {
      const content = read(filePath);
      expect(countAgentMeshSections(content)).toBe(1);
      expect(content).toContain(AGENT_NOTE_START);
      expect(content).toContain(AGENT_NOTE_END);
      expect(content).toBe(`${note}\n`);
    }
  });

  it('leaves a Gemini CLI install untouched: no config folder, no edit of its file', () => {
    const home = freshHome('gemini-cli-only');
    fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
    const own = '# My Gemini CLI rules\nAnswer in Portuguese.\n';
    fs.writeFileSync(gemini(home).cliFile, own, 'utf8');

    const results = installUserNote(home);
    expect(results[2]).toEqual({
      path: gemini(home).path,
      status: 'skipped',
      reason: NOT_INSTALLED,
    });
    expect(fs.existsSync(gemini(home).folder)).toBe(false);
    expect(read(gemini(home).cliFile)).toBe(own);
  });

  it('treats a `config` that is a regular file as not installed, and does not open it', () => {
    const home = freshHome('config-is-a-file');
    const configFile = gemini(home).folder;
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, 'not a folder\n', 'utf8');

    const results = installUserNote(home);
    expect(results[2]).toEqual({
      path: gemini(home).path,
      status: 'skipped',
      reason: NOT_INSTALLED,
    });
    expect(read(configFile)).toBe('not a folder\n');
    expect(fs.existsSync(gemini(home).cliFile)).toBe(false);
  });

  it('keep the text the owner wrote, and a second run changes nothing', () => {
    const home = freshHome('owner-text');
    const claudeMd = path.join(home, '.claude', 'CLAUDE.md');
    const own = '# My Claude rules\nNever push without asking.\n';
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(claudeMd, own, 'utf8');
    // Antigravity installed, and its file already holds the owner's rules.
    fs.mkdirSync(gemini(home).folder, { recursive: true });
    const geminiOwn = '# Antigravity rules of my own\n';
    fs.writeFileSync(gemini(home).path, geminiOwn, 'utf8');

    expect(statuses(installUserNote(home))).toEqual([
      ['CLAUDE.md', 'appended'],
      ['AGENTS.md', 'created'],
      ['GEMINI.md', 'appended'],
    ]);
    const content = read(claudeMd);
    expect(content.startsWith(own)).toBe(true);
    expect(content).toContain('Never push without asking.');
    expect(countAgentMeshSections(content)).toBe(1);
    const geminiContent = read(gemini(home).path);
    expect(geminiContent.startsWith(geminiOwn)).toBe(true);
    expect(countAgentMeshSections(geminiContent)).toBe(1);

    expect(statuses(installUserNote(home))).toEqual([
      ['CLAUDE.md', 'unchanged'],
      ['AGENTS.md', 'unchanged'],
      ['GEMINI.md', 'unchanged'],
    ]);
    expect(read(claudeMd)).toBe(content);
    expect(read(gemini(home).path)).toBe(geminiContent);
  });
});

describe('the note text is the same in every copy', () => {
  it('carries no machine path and no unfilled token', () => {
    expect(note).not.toContain('__FORGE_');
    expect(note).not.toMatch(/[A-Za-z]:[\\/]/u);
    expect(note).not.toContain('forge.sh');
  });

  it('lands byte for byte in all three files, including the guest', () => {
    // The old note filled in the bus folder, so a user-wide copy and a workspace
    // copy could not share one template. They do now, and this is the proof:
    // whatever the file, the bytes inside the markers are the same bytes.
    const home = freshHome('same-text');
    fs.mkdirSync(gemini(home).folder, { recursive: true });
    installUserNote(home);
    for (const filePath of paths(home)) {
      expect(read(filePath)).toBe(`${note}\n`);
    }
  });

  it('carries no delegation policy into any user file', () => {
    // All three copies are read by every Claude Code / Codex / Antigravity
    // session on the machine, so none may hold this owner's local-lane
    // delegation rules — or any of the other text that moved into the skills.
    const home = freshHome('no-policy');
    fs.mkdirSync(gemini(home).folder, { recursive: true });
    installUserNote(home);
    for (const filePath of paths(home)) {
      const content = read(filePath);
      expect(countAgentMeshSections(content)).toBe(1);
      expect(content).toContain('ignore this section');
      for (const old of [
        'Who does what',
        'delegate the implementing',
        'fresh Forge chat per',
        'State, as Forge recorded it',
        'Control server',
      ]) {
        expect(content).not.toContain(old);
      }
    }
  });
});

describe('the refresh on a start', () => {
  it('replaces a stale section and leaves the owner text beside it', () => {
    const home = freshHome('refresh-stale');
    const codexMd = path.join(home, '.codex', 'AGENTS.md');
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    const own = 'Codex rules of my own.\n';
    fs.writeFileSync(codexMd, `${own}\n${stale}\n`, 'utf8');

    const results = refreshUserNote(home);
    expect(statuses(results)).toEqual([
      ['CLAUDE.md', 'skipped'],
      ['AGENTS.md', 'replaced'],
      ['GEMINI.md', 'skipped'],
    ]);
    const content = read(codexMd);
    expect(content).toBe(`${own}\n${note}\n`);
    expect(content).not.toContain('the note an older build wrote');
    expect(countAgentMeshSections(content)).toBe(1);
  });

  it('leaves a marker-less file byte-identical and a missing file missing', () => {
    const home = freshHome('refresh-untouched');
    const codexMd = path.join(home, '.codex', 'AGENTS.md');
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    const own = '# Mine\nNo note here, and none wanted.\n';
    fs.writeFileSync(codexMd, own, 'utf8');

    const results = refreshUserNote(home);
    expect(statuses(results)).toEqual([
      ['CLAUDE.md', 'skipped'],
      ['AGENTS.md', 'skipped'],
      ['GEMINI.md', 'skipped'],
    ]);
    expect(read(codexMd)).toBe(own);
    // No folder was created for the file that was not there: a start does not
    // write into a home folder the owner never asked Forge to touch.
    expect(fs.existsSync(path.join(home, '.claude'))).toBe(false);
    expect(fs.existsSync(path.join(home, '.gemini'))).toBe(false);
  });

  it("replaces a stale Antigravity section without touching Gemini CLI's file", () => {
    const home = freshHome('refresh-antigravity');
    fs.mkdirSync(gemini(home).folder, { recursive: true });
    const own = 'Antigravity rules of my own.\n';
    fs.writeFileSync(gemini(home).path, `${own}\n${stale}\n`, 'utf8');
    const cliOwn = 'Gemini CLI rules.\n';
    fs.writeFileSync(gemini(home).cliFile, cliOwn, 'utf8');

    const results = refreshUserNote(home);
    expect(statuses(results)).toEqual([
      ['CLAUDE.md', 'skipped'],
      ['AGENTS.md', 'skipped'],
      ['GEMINI.md', 'replaced'],
    ]);
    const content = read(gemini(home).path);
    expect(content.startsWith(own)).toBe(true);
    expect(content).toContain(note.trimEnd());
    expect(content).not.toContain('the note an older build wrote');
    expect(read(gemini(home).cliFile)).toBe(cliOwn);
  });

  it("never creates Antigravity's file when its folder is there but the file is not", () => {
    // A refresh is replace-only for the guest too: an empty `~/.gemini/config/`
    // means the owner installed Antigravity but never ran the command, and a
    // start is not the moment to change their mind for them.
    const home = freshHome('refresh-guest-missing');
    fs.mkdirSync(gemini(home).folder, { recursive: true });

    const results = refreshUserNote(home);
    expect(statuses(results)).toEqual([
      ['CLAUDE.md', 'skipped'],
      ['AGENTS.md', 'skipped'],
      ['GEMINI.md', 'skipped'],
    ]);
    expect(fs.existsSync(gemini(home).path)).toBe(false);
  });

  it('is idempotent: a section already up to date is not rewritten', () => {
    const home = freshHome('refresh-idempotent');
    fs.mkdirSync(gemini(home).folder, { recursive: true });
    installUserNote(home);
    const claudeMd = path.join(home, '.claude', 'CLAUDE.md');
    const written = read(claudeMd);
    expect(statuses(refreshUserNote(home))).toEqual([
      ['CLAUDE.md', 'unchanged'],
      ['AGENTS.md', 'unchanged'],
      ['GEMINI.md', 'unchanged'],
    ]);
    expect(read(claudeMd)).toBe(written);
  });
});

/**
 * A note the owner pasted themselves has no registry record, so the uninstall
 * would leave it behind. `workspaceBootstrap.refreshUserNotesAndCliSkills`
 * records exactly the results a mesh-on start refreshes, which is what puts a
 * hand-added file in the uninstall's reach — asserted here against the real
 * registry functions rather than through VS Code.
 */
describe('a user-wide note the owner added by hand', () => {
  it('is recorded when a start refreshes it, and the uninstall takes it out', () => {
    const home = freshHome('hand-added');
    const registry = noteFilesRegistryPath(home);
    const claudeMd = path.join(home, '.claude', 'CLAUDE.md');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    const own = '# My Claude rules\nNever push without asking.\n';
    fs.writeFileSync(claudeMd, `${own}\n${stale}\n`, 'utf8');

    const results = refreshUserNote(home);
    expect(statuses(results)).toEqual([
      ['CLAUDE.md', 'replaced'],
      ['AGENTS.md', 'skipped'],
      ['GEMINI.md', 'skipped'],
    ]);
    expect(read(claudeMd)).toBe(`${own}\n${note}\n`);
    expect(recordNoteFiles(registry, results)).toBeUndefined();
    expect(readNoteFiles(registry).map((record) => path.basename(record.path))).toEqual([
      'CLAUDE.md',
    ]);

    const removed = removeRecordedAgentNotes(registry);
    expect(removed.find((result) => path.basename(result.path) === 'CLAUDE.md')?.status).toBe(
      'removed',
    );
    // The owner's lines are what is left, and the registry is empty again.
    expect(read(claudeMd)).toBe(own);
    expect(readNoteFiles(registry)).toEqual([]);
  });
});

describe('the message the command shows', () => {
  it('names the skipped Antigravity file in the exact text, as information', () => {
    // R4: a machine with no `~/.gemini/config/` is the ordinary case, so the
    // line it earns is part of the message a user reads, not a warning. Pinned
    // whole: the summary sentence, all three paths with their statuses, and the
    // reason, with nothing added for the skip.
    const home = freshHome('message-skipped');
    const results = installUserNote(home);
    expect(formatUserNoteCommandMessage(results, [], [])).toBe(
      'Forge added its agent note to CLAUDE.md and AGENTS.md. Turning off "Talk to Forge" ' +
        '(agent_bus.enabled) removes workspace notes only; the copy in your own files stays ' +
        'until you uninstall Forge, which removes every one. ' +
        `Files: ${paths(home)[0]} (created); ${paths(home)[1]} (created); ` +
        `${paths(home)[2]} (skipped: ${NOT_INSTALLED}). `,
    );
  });

  it('says all three were written when Antigravity is installed', () => {
    const home = freshHome('message-installed');
    fs.mkdirSync(gemini(home).folder, { recursive: true });
    const results = installUserNote(home);
    const message = formatUserNoteCommandMessage(results, [], []);
    expect(message).toContain('added its agent note to CLAUDE.md and AGENTS.md and GEMINI.md');
    expect(message).not.toContain(NOT_INSTALLED);
  });
});
