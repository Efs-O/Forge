/**
 * Phase B, criterion 8 of `docs/plans/AGENT_DOCS_GAP_AUDIT_PLAN.md`: the agent
 * note is refreshed when its text changes, and a refresh never re-adds a
 * section the owner deleted.
 *
 * Phase A row C9 found the note is written once per workspace
 * (`src/vscode/workspaceBootstrap.ts` gated the install on `NOTE_INSTALLED_MARKER`),
 * so a change to `AGENT_NOTE_TEMPLATE` reached only workspaces that had never
 * had the note. These cases are the criterion, and they are the ledger's cells
 * for the hash record (crash mid-write, owner-process death): the hash is stored
 * only after the writes, so a crash leaves the old hash and the refresh repeats
 * with the same text.
 *
 * The shipped-knowledge change took `install` out of `planNoteInstall`: a start
 * refreshes a section that is already there and creates nothing, so the palette
 * command is the only thing that writes a first note. That is also how a
 * workspace that got the long note years ago picks up the short one — the first
 * case below is exactly that, with a sample of the old text kept here.
 *
 * Everything exercised here is pure (temp folders and `fs`), no VS Code: the
 * decision is `planNoteInstall`, the writes are `installAgentMeshNote` /
 * `refreshAgentMeshNote`, and the bootstrap in `workspaceBootstrap.ts` is the
 * only thing that calls them.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  AGENT_NOTE_END,
  AGENT_NOTE_START,
  buildAgentMeshNote,
} from '../../src/agentMesh/bus/agentMeshNote';
import {
  hashAgentMeshNote,
  installAgentMeshNote,
  mayRememberNoteHash,
  planNoteInstall,
  refreshAgentMeshNote,
} from '../../src/vscode/agentMeshNoteSetup';

const note = buildAgentMeshNote();
/** A body from the note before this change — a short excerpt of the long text
 *  that used to ship, kept verbatim so the refresh is judged against real bytes
 *  and not against a fake the current writer would also produce. */
const oldLongBody = [
  '## Forge agent bus',
  '',
  'If `C:/Users/tester/.forge/agent-bus/forge.sh` does not exist, ignore this section.',
  '**Who does what.** Plan and review; delegate the implementing to a fresh Forge chat per task.',
  'The bus is local only: `forge.sh who` lists the chats.',
].join('\n');
/** The old section, written with the file's own line ending. */
const oldNoteWith = (eol: string): string =>
  [AGENT_NOTE_START, ...oldLongBody.split('\n'), AGENT_NOTE_END].join(eol);
/** A note whose text differs from the current one, so a hash difference is real
 *  and not a fixture artefact. */
const oldNote = oldNoteWith('\n');

const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-refresh-'));
afterAll(() =>
  fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
);

/** A registry of its own, never the operator's `~/.forge`. These roots sit
 *  outside any git repository, so nothing here consults it; the parameter is
 *  still required, so the answer has to come from somewhere test-owned. */
const registry = path.join(runDir, 'note-files.json');

const makeRoot = (name: string, files: Record<string, string>): string => {
  const root = path.join(runDir, name);
  fs.mkdirSync(path.join(root, '.forge'), { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, file), content, 'utf8');
  }
  return root;
};
const readNoteFile = (root: string, file: string): string =>
  fs.readFileSync(path.join(root, file), 'utf8');
const statuses = (results: { path: string; status: string }[]): [string, string][] =>
  results.map((result) => [path.basename(result.path), result.status]);

describe('what a start should do about the note (criterion 8c, 8d)', () => {
  it('refreshes only when the rendered note changed, and never installs', () => {
    const hash = hashAgentMeshNote(note);
    // A workspace Forge never installed is left alone even when its files hold a
    // marked section the owner pasted: that text is theirs, and a start is not
    // the moment to decide about it.
    expect(planNoteInstall(false, undefined, hash)).toBe('none');
    expect(planNoteInstall(true, hash, hash)).toBe('none');
    expect(planNoteInstall(true, hashAgentMeshNote(oldNote), hash)).toBe('refresh');
    // A workspace installed before the hash existed is treated as stale, so the
    // first start on a build that carries the hash refreshes it once.
    expect(planNoteInstall(true, undefined, hash)).toBe('refresh');
  });

  it('a marker saying installed with no note file on disk is still no install', () => {
    const hash = hashAgentMeshNote(note);
    // The uninstall case from the laptop audit: VS Code keeps workspaceState, so
    // the marker is still true after Forge and its note files were deleted. A
    // start there used to re-create the files; now it writes nothing, and the
    // owner's deletion stands until they run the command themselves.
    expect(planNoteInstall(true, hash, hash)).toBe('none');
    expect(planNoteInstall(true, hashAgentMeshNote(oldNote), hash)).toBe('refresh');
  });

  it('hashes the note byte for byte, so the hash and the write cannot disagree', () => {
    expect(hashAgentMeshNote(note)).not.toBe(hashAgentMeshNote(oldNote));
    expect(hashAgentMeshNote(buildAgentMeshNote())).toBe(hashAgentMeshNote(note));
    expect(hashAgentMeshNote(note)).toMatch(/^[0-9a-f]{64}$/u);
  });
});

describe('the refresh replaces a section that is already there (criterion 8a)', () => {
  const ownerRule = 'Keep your own rules here: deploy with `npm run ship`.';
  const root = makeRoot('replace-existing', {
    'AGENTS.md': `${ownerRule}\n\n${oldNote}\n`,
    'CLAUDE.md': `# Project\n\n${oldNote}\n`,
  });

  it('turns the long note into the short one and leaves the owner text alone', () => {
    const results = refreshAgentMeshNote([root], registry);
    expect(statuses(results)).toEqual([
      ['AGENTS.md', 'replaced'],
      ['CLAUDE.md', 'replaced'],
    ]);
    for (const file of ['AGENTS.md', 'CLAUDE.md']) {
      const content = readNoteFile(root, file);
      expect(content).toContain(note.trimEnd());
      expect(content).not.toContain('Who does what');
      expect(content).not.toContain('forge.sh who');
    }
    expect(readNoteFile(root, 'AGENTS.md')).toBe(`${ownerRule}\n\n${note}\n`);
    expect(readNoteFile(root, 'CLAUDE.md')).toBe(`# Project\n\n${note}\n`);
  });

  it('is idempotent: a second refresh with the same note writes nothing', () => {
    const results = refreshAgentMeshNote([root], registry);
    expect(statuses(results)).toEqual([
      ['AGENTS.md', 'unchanged'],
      ['CLAUDE.md', 'unchanged'],
    ]);
  });

  it('replaces a marked section in a CRLF file byte for byte outside it', () => {
    const crlfRoot = makeRoot('replace-existing-crlf', {
      'AGENTS.md': `${ownerRule}\r\n\r\n${oldNoteWith('\r\n')}\r\n## Tail\r\nWritten by hand.\r\n`,
    });
    const results = refreshAgentMeshNote([crlfRoot], registry);
    expect(statuses(results)).toEqual([
      ['AGENTS.md', 'replaced'],
      ['CLAUDE.md', 'skipped'],
    ]);
    const content = readNoteFile(crlfRoot, 'AGENTS.md');
    expect(content).toBe(
      `${ownerRule}\r\n\r\n${note.split('\n').join('\r\n')}\r\n## Tail\r\nWritten by hand.\r\n`,
    );
    expect(content).not.toContain(`${AGENT_NOTE_START}\n`);
    // A second pass finds the CRLF section it wrote and does not touch the file.
    expect(refreshAgentMeshNote([crlfRoot], registry)[0]?.status).toBe('unchanged');
  });
});

describe('a refresh never creates or appends (criterion 8b)', () => {
  it('leaves a file whose section the owner deleted exactly as it was', () => {
    const deleted = 'Keep your own rules here.\n\nDeploy with `npm run ship`.\n';
    const root = makeRoot('owner-deleted', { 'AGENTS.md': deleted });
    const results = refreshAgentMeshNote([root], registry);
    const agents = results.find((result) => result.path.endsWith('AGENTS.md'));
    const claude = results.find((result) => result.path.endsWith('CLAUDE.md'));
    expect(agents?.status).toBe('skipped');
    expect(agents?.reason).toContain('the owner removed it');
    expect(claude?.status).toBe('skipped');
    expect(claude?.reason).toContain('no file');
    expect(readNoteFile(root, 'AGENTS.md')).toBe(deleted);
  });

  it('leaves a workspace with no instruction files at all untouched', () => {
    const root = makeRoot('no-files', {});
    const results = refreshAgentMeshNote([root], registry);
    expect(results.every((result) => result.status === 'skipped')).toBe(true);
    expect(fs.existsSync(path.join(root, 'AGENTS.md'))).toBe(false);
  });

  it('leaves a half-deleted section (one marker) alone rather than guess where it ends', () => {
    const torn = `Own rules.\n\n${AGENT_NOTE_START}\nleftover text to the end`;
    const root = makeRoot('torn-section', { 'AGENTS.md': torn });
    const results = refreshAgentMeshNote([root], registry);
    expect(results.find((r) => r.path.endsWith('AGENTS.md'))?.status).toBe('skipped');
    expect(results.find((r) => r.path.endsWith('AGENTS.md'))?.reason).toBe(
      'start marker with no end marker',
    );
    expect(readNoteFile(root, 'AGENTS.md')).toBe(torn);
  });

  it('leaves overlapping sections alone, and says so with the flag the hash rule reads', () => {
    // Two starts, two ends: positional pairing would make overlapping spans and
    // delete the owner's line between them. `torn` is what keeps the workspace
    // from being marked done, so a refresh that met this file must carry it.
    const torn = `Own rules.\n\n${AGENT_NOTE_START}\na\nMine.\n${AGENT_NOTE_START}\nb\n${AGENT_NOTE_END}\n${AGENT_NOTE_END}\n`;
    const root = makeRoot('overlapping-sections', { 'AGENTS.md': torn });
    const results = refreshAgentMeshNote([root], registry);
    const agents = results.find((r) => r.path.endsWith('AGENTS.md'));
    expect(agents?.status).toBe('skipped');
    expect(agents?.reason).toBe('start marker with no end marker');
    expect(agents?.torn).toBe(true);
    expect(mayRememberNoteHash(results)).toBe(false);
    expect(readNoteFile(root, 'AGENTS.md')).toBe(torn);
  });
});

describe('the install command still writes a first note (criterion 8d)', () => {
  it('creates AGENTS.md with the section and CLAUDE.md as the @AGENTS.md import', () => {
    const root = makeRoot('first-install', {});
    const results = installAgentMeshNote([root], registry);
    expect(statuses(results)).toEqual([
      ['AGENTS.md', 'created'],
      ['CLAUDE.md', 'created'],
    ]);
    const content = readNoteFile(root, 'AGENTS.md');
    expect(content).toContain(AGENT_NOTE_START);
    expect(content).toContain(AGENT_NOTE_END);
    expect(content).toContain(note.trimEnd());
    // The created `CLAUDE.md` is the import and nothing else: an import plus a
    // copy of the section would put the same text into Claude's context twice.
    expect(readNoteFile(root, 'CLAUDE.md')).toBe('@AGENTS.md\n');
  });

  it('adds the section beside existing text, and creates the file that is missing', () => {
    const root = makeRoot('first-install-claude', { 'CLAUDE.md': '# Mine\n\nMy rules.\n' });
    const results = installAgentMeshNote([root], registry);
    // Both files, because that is what each agent reads: a Claude Code session
    // reads `CLAUDE.md` and ignores `AGENTS.md` when it exists, and Codex reads
    // only `AGENTS.md`, so the section has to be in whichever one is opened.
    expect(statuses(results)).toEqual([
      ['AGENTS.md', 'created'],
      ['CLAUDE.md', 'appended'],
    ]);
    expect(readNoteFile(root, 'AGENTS.md')).toContain(note.trimEnd());
    const content = readNoteFile(root, 'CLAUDE.md');
    expect(content.startsWith('# Mine\n\nMy rules.\n')).toBe(true);
    expect(content).toContain('My rules.');
    expect(content).toContain(AGENT_NOTE_START);
    expect(content).toContain(note.trimEnd());
  });

  it('leaves a CLAUDE.md that already imports AGENTS.md exactly as the owner wrote it', () => {
    const root = makeRoot('first-install-import', { 'CLAUDE.md': '# Mine\n\n@AGENTS.md\n' });
    const results = installAgentMeshNote([root], registry);
    expect(statuses(results)).toEqual([['AGENTS.md', 'created']]);
    expect(readNoteFile(root, 'AGENTS.md')).toContain(note.trimEnd());
    expect(readNoteFile(root, 'CLAUDE.md')).toBe('# Mine\n\n@AGENTS.md\n');
  });

  it('a refresh creates nothing, in a root that never had the install', () => {
    const root = makeRoot('refresh-creates-nothing', { 'CLAUDE.md': '@AGENTS.md\n' });
    const results = refreshAgentMeshNote([root], registry);
    expect(statuses(results)).toEqual([
      ['AGENTS.md', 'skipped'],
      ['CLAUDE.md', 'skipped'],
    ]);
    expect(fs.existsSync(path.join(root, 'AGENTS.md'))).toBe(false);
    expect(readNoteFile(root, 'CLAUDE.md')).toBe('@AGENTS.md\n');
  });
});
