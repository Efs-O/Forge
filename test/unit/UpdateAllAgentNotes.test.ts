/**
 * `Forge: Update Agent Notes in All Workspaces` (`src/vscode/updateAllAgentNotes.ts`):
 * the one path that reaches a workspace whose mesh is off, or that nobody has
 * opened since the note text changed.
 *
 * The guarantee the owner will check is that this command cannot damage a file:
 * it rewrites the marked block and nothing else, in the file's own line endings,
 * and it never adds a block the owner deleted. The facts it writes come from the
 * block already in the file — that workspace's config path and mesh state, not
 * this window's — which is the second thing pinned here.
 *
 * The registry and both homes are temporary folders this file builds.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AGENT_NOTE_END,
  AGENT_NOTE_START,
  NOTE_STATE_ANCHOR,
  buildAgentMeshNote,
  countAgentMeshSections,
  type AgentMeshNoteFacts,
} from '../../src/agentMesh/bus/agentMeshNote';
import { noteFilesRegistryPath, recordNoteFiles } from '../../src/agentMesh/bus/agentNoteRemoval';
import { describeUpdateAllNotes, updateAllAgentNotes } from '../../src/vscode/updateAllAgentNotes';
import { userNoteFiles } from '../../src/vscode/agentUserNote';

const NEW_BUS_DIR = 'C:/Users/tester/.forge/agent-bus';
/** The facts an older build recorded, so a refresh has something to change. */
const OLD_FACTS: AgentMeshNoteFacts = {
  busDir: 'C:/old/machine/.forge/agent-bus',
  configPath: 'N:/projects/other/.forge/config.yaml',
  meshState: 'control server on, port 8799 (loopback only); agent bus on',
};
/** The same note the command would write today: the old facts, today's bus folder. */
const CURRENT_FACTS: AgentMeshNoteFacts = { ...OLD_FACTS, busDir: NEW_BUS_DIR };

const OWN = '# My project\nBuild with npm run ci.\n';
const TAIL = '\n## My own notes\nDo not touch main.\n';

let home: string;
let registry: string;

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

/** A workspace file holding an old block between the owner's own text. */
function writeWorkspaceNote(filePath: string, scope: 'workspace' | 'user'): string {
  writeFile(filePath, `${OWN}\n${buildAgentMeshNote(OLD_FACTS, scope)}\n${TAIL}`);
  return filePath;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'update-all-notes-'));
  registry = noteFilesRegistryPath(home);
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const read = (filePath: string): string => fs.readFileSync(filePath, 'utf8');
const findFor = (
  results: { path: string; status: string; reason?: string }[],
  filePath: string,
): { path: string; status: string; reason?: string } | undefined =>
  results.find((result) => result.path === path.resolve(filePath));
const statusOf = (
  results: { path: string; status: string }[],
  filePath: string,
): string | undefined => findFor(results, filePath)?.status;
const reasonOf = (
  results: { path: string; status: string; reason?: string }[],
  filePath: string,
): string | undefined => findFor(results, filePath)?.reason;

/** Are the two stretches of text outside the markers — before and after — equal? */
function outsideMarkersUnchanged(before: string, after: string): boolean {
  const cut = (text: string): [string, string] => {
    const start = text.indexOf(AGENT_NOTE_START);
    const end = text.indexOf(AGENT_NOTE_END) + AGENT_NOTE_END.length;
    return [text.slice(0, start), text.slice(end)];
  };
  const [beforeOutside, afterOutside] = [cut(before), cut(after)];
  return beforeOutside[0] === afterOutside[0] && beforeOutside[1] === afterOutside[1];
}

describe('rewriting the marked block in every recorded file', () => {
  it('replaces an old workspace block and keeps the owner text byte for byte', () => {
    const agents = writeWorkspaceNote(path.join(home, 'repo', 'AGENTS.md'), 'workspace');
    const before = read(agents);
    recordNoteFiles(registry, [{ path: agents, status: 'appended' }]);

    const results = updateAllAgentNotes(registry, home, NEW_BUS_DIR);
    expect(statusOf(results, agents)).toBe('replaced');
    const after = read(agents);
    expect(outsideMarkersUnchanged(before, after)).toBe(true);
    expect(after.startsWith(`${OWN}\n`)).toBe(true);
    expect(after.endsWith(TAIL)).toBe(true);
    expect(countAgentMeshSections(after)).toBe(1);
    expect(after).toContain(NEW_BUS_DIR);
    expect(after).not.toContain('C:/old/machine');
    // The other two facts came from the old block, not from this window.
    expect(after).toContain('N:/projects/other/.forge/config.yaml');
    expect(after).toContain(OLD_FACTS.meshState);
  });

  it('reuses the user scope for the two user files, so the delegation cut survives', () => {
    const claudeMd = userNoteFiles(home)[0].path;
    writeFile(claudeMd, `${buildAgentMeshNote(OLD_FACTS, 'user')}\n`);
    recordNoteFiles(registry, [{ path: claudeMd, status: 'created' }]);

    const results = updateAllAgentNotes(registry, home, NEW_BUS_DIR);
    expect(statusOf(results, claudeMd)).toBe('replaced');
    const after = read(claudeMd);
    // The user copy has no "Who does what" policy, and now carries today's bus folder.
    expect(after).not.toContain('**Who does what.**');
    expect(after).toContain(NEW_BUS_DIR);
    expect(after).toBe(`${buildAgentMeshNote(CURRENT_FACTS, 'user')}\n`);
  });

  it('keeps a CRLF file in CRLF and says unchanged when the text already matches', () => {
    const agents = path.join(home, 'repo', 'AGENTS.md');
    const current = buildAgentMeshNote(CURRENT_FACTS, 'workspace').split('\n').join('\r\n');
    writeFile(agents, `${OWN.replace(/\n/u, '\r\n')}\r\n${current}\r\n`);
    recordNoteFiles(registry, [{ path: agents, status: 'created' }]);

    expect(statusOf(updateAllAgentNotes(registry, home, NEW_BUS_DIR), agents)).toBe('unchanged');
    expect(read(agents)).toBe(`${OWN.replace(/\n/u, '\r\n')}\r\n${current}\r\n`);
  });

  it('skips a block with no State/Config line, and writes nothing', () => {
    const agents = path.join(home, 'repo', 'AGENTS.md');
    const old = buildAgentMeshNote(OLD_FACTS, 'workspace');
    const torn = old
      .split('\n')
      .filter((line) => !line.startsWith('Config: `'))
      .join('\n');
    writeFile(agents, `${OWN}\n${torn}\n${TAIL}`);
    recordNoteFiles(registry, [{ path: agents, status: 'created' }]);

    const results = updateAllAgentNotes(registry, home, NEW_BUS_DIR);
    expect(statusOf(results, agents)).toBe('skipped');
    expect(reasonOf(results, agents)).toBe('old block has no State/Config line');
    expect(read(agents)).toBe(`${OWN}\n${torn}\n${TAIL}`);
  });

  it('skips a State line that is there but empty, for the same reason', () => {
    const agents = path.join(home, 'repo', 'AGENTS.md');
    const old = buildAgentMeshNote(OLD_FACTS, 'workspace');
    const emptyState = old.replace(
      `${NOTE_STATE_ANCHOR} ${OLD_FACTS.meshState}`,
      NOTE_STATE_ANCHOR,
    );
    writeFile(agents, `${OWN}\n${emptyState}\n${TAIL}`);
    recordNoteFiles(registry, [{ path: agents, status: 'created' }]);
    expect(reasonOf(updateAllAgentNotes(registry, home, NEW_BUS_DIR), agents)).toBe(
      'old block has no State/Config line',
    );
  });

  it('leaves a file whose block the owner deleted deleted, and says so', () => {
    const agents = path.join(home, 'repo', 'AGENTS.md');
    writeFile(agents, `${OWN}${TAIL}`);
    recordNoteFiles(registry, [{ path: agents, status: 'created' }]);
    const results = updateAllAgentNotes(registry, home, NEW_BUS_DIR);
    expect(statusOf(results, agents)).toBe('skipped');
    expect(reasonOf(results, agents)).toContain('no marked section');
    expect(read(agents)).toBe(`${OWN}${TAIL}`);
  });

  it('ignores a recorded folder — a CLI-agent skill is not a note file', () => {
    const skill = path.join(home, '.claude', 'skills', 'hf-download');
    writeFile(path.join(skill, 'SKILL.md'), '# hf-download\n');
    recordNoteFiles(registry, [{ path: skill, status: 'created' }]);
    expect(updateAllAgentNotes(registry, home, NEW_BUS_DIR)).toEqual([]);
    expect(fs.existsSync(skill)).toBe(true);
  });

  it('reports a recorded file it cannot read, instead of failing the run', () => {
    const gone = path.join(home, 'repo', 'CLAUDE.md');
    recordNoteFiles(registry, [{ path: gone, status: 'created' }]);
    const results = updateAllAgentNotes(registry, home, NEW_BUS_DIR);
    expect(statusOf(results, gone)).toBe('error');
    expect(reasonOf(results, gone)).toContain('could not read it');
  });

  it('rewrites every recorded file in one run', () => {
    const workspace = writeWorkspaceNote(path.join(home, 'repo', 'AGENTS.md'), 'workspace');
    const userFile = userNoteFiles(home)[1].path;
    writeFile(userFile, `${buildAgentMeshNote(OLD_FACTS, 'user')}\n`);
    recordNoteFiles(registry, [
      { path: workspace, status: 'created' },
      { path: userFile, status: 'created' },
    ]);
    const results = updateAllAgentNotes(registry, home, NEW_BUS_DIR);
    expect(results.map((result) => result.status)).toEqual(['replaced', 'replaced']);
    expect(read(workspace)).toContain(NEW_BUS_DIR);
    expect(read(userFile)).toContain(NEW_BUS_DIR);
  });
});

describe('the message the command shows', () => {
  it('lists what it updated, and what it left alone with the reason', () => {
    const message = describeUpdateAllNotes([
      { path: 'N:/a/AGENTS.md', status: 'replaced' },
      { path: 'N:/b/AGENTS.md', status: 'unchanged' },
      { path: 'N:/c/AGENTS.md', status: 'skipped', reason: 'old block has no State/Config line' },
    ]);
    expect(message).toContain('updated the agent note in N:/a/AGENTS.md');
    expect(message).toContain('already current in 1 file(s)');
    expect(message).toContain('left N:/c/AGENTS.md (old block has no State/Config line)');
    expect(describeUpdateAllNotes([])).toBe('Forge found no agent-note file to update.');
  });
});
