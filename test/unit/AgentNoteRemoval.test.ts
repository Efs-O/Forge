/**
 * Getting the agent note back out again: the registry of files Forge wrote it
 * into, and the removal the mesh-off start and the uninstall both run.
 *
 * The two guarantees the owner will check are pinned here. The first is that a
 * removal costs the workspace nothing: everything outside the markers survives
 * byte for byte, in the file's own line endings. The second is that Forge only
 * ever deletes a file it created and left empty — a file it merely wrote a
 * section into keeps its file, even when that file holds nothing else.
 *
 * Every path here is in a temporary folder, including the registry: a test that
 * reached the real `~/.forge` would rewrite the operator's own note list.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGENTS_MD_IMPORT_FILE_CONTENT,
  AGENT_NOTE_START,
  buildAgentMeshNote,
  type AgentMeshNoteFacts,
} from '../../src/agentMesh/bus/agentMeshNote';
import {
  noteFilesRegistryPath,
  readNoteFiles,
  recordNoteFiles,
  removeNoteFromFile,
  removeRecordedAgentNotes,
  removeWorkspaceAgentNotes,
} from '../../src/agentMesh/bus/agentNoteRemoval';
import { runUninstall } from '../../src/uninstall';

/** Makes one file's read fail with a chosen code. `vi.spyOn(fs, 'readFileSync')`
 *  cannot do it: the `fs` namespace is not configurable here ("Cannot redefine
 *  property"). So the module is wrapped instead, and every other read goes
 *  straight to the real function. */
const readFault = vi.hoisted(() => ({ file: undefined as string | undefined, code: 'EBUSY' }));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const readFileSync = ((file: fs.PathOrFileDescriptor, options?: unknown) => {
    if (readFault.file !== undefined && file === readFault.file) {
      throw Object.assign(new Error(`${readFault.code}: injected read failure`), {
        code: readFault.code,
      });
    }
    return actual.readFileSync(file, options as BufferEncoding);
  }) as typeof actual.readFileSync;
  return { ...actual, readFileSync };
});

const facts: AgentMeshNoteFacts = {
  busDir: 'C:/Users/tester/.forge/agent-bus',
  configPath: 'C:/Users/tester/config.yaml',
  meshState: 'control server on, port 8799 (loopback only); agent bus off',
};
const note = buildAgentMeshNote(facts);
const noteCrlf = note.split('\n').join('\r\n');

/** A temporary home: the registry lives under it, never under the operator's. */
let home: string;
let registry: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-note-remove-'));
  registry = noteFilesRegistryPath(home);
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function write(filePath: string, content: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

describe('the registry of files Forge wrote the note into', () => {
  it('keeps a file Forge created deletable through every later refresh', () => {
    const target = path.resolve(path.join(home, 'AGENTS.md'));
    expect(recordNoteFiles(registry, [{ path: target, status: 'created' }])).toBeUndefined();
    recordNoteFiles(registry, [{ path: target, status: 'replaced' }]);
    expect(readNoteFiles(registry)).toEqual([{ path: target, created: true }]);
  });

  it('records a file it only wrote into as one it must never delete', () => {
    const agents = path.resolve(path.join(home, 'AGENTS.md'));
    const claude = path.resolve(path.join(home, 'CLAUDE.md'));
    recordNoteFiles(registry, [
      { path: claude, status: 'appended' },
      { path: agents, status: 'unchanged' },
    ]);
    expect(readNoteFiles(registry)).toEqual([
      { path: agents, created: false },
      { path: claude, created: false },
    ]);
  });

  it('records nothing for a file it skipped or could not read', () => {
    recordNoteFiles(registry, [
      { path: path.join(home, 'AGENTS.md'), status: 'skipped' },
      { path: path.join(home, 'CLAUDE.md'), status: 'error' },
    ]);
    expect(readNoteFiles(registry)).toEqual([]);
    expect(fs.existsSync(registry)).toBe(false);
  });

  it('reads a torn registry as empty, and the next record rebuilds it', () => {
    write(registry, '{ "version": 1, "files":');
    expect(readNoteFiles(registry)).toEqual([]);
    const target = path.resolve(path.join(home, 'AGENTS.md'));
    recordNoteFiles(registry, [{ path: target, status: 'created' }]);
    expect(readNoteFiles(registry)).toEqual([{ path: target, created: true }]);
  });

  it('reads a newer build’s registry as empty, but a record refuses to replace it', () => {
    const newer = JSON.stringify({ version: 9, files: [] });
    write(registry, newer);
    expect(readNoteFiles(registry)).toEqual([]);
    const target = path.resolve(path.join(home, 'AGENTS.md'));
    expect(recordNoteFiles(registry, [{ path: target, status: 'created' }])).toMatch(
      /^could not read agent note files in .*newer Forge \(registry version 9\)/,
    );
    expect(fs.readFileSync(registry, 'utf8')).toBe(newer);
  });

  it('refuses to replace a newer registry that holds records, and leaves its bytes alone', () => {
    const newer = `${JSON.stringify(
      { version: 2, files: [{ path: '/a/AGENTS.md', created: true, from_next_build: true }] },
      null,
      2,
    )}\n`;
    write(registry, newer);
    const target = path.resolve(path.join(home, 'AGENTS.md'));
    expect(recordNoteFiles(registry, [{ path: target, status: 'created' }])).toMatch(
      /^could not read agent note files in .*newer Forge \(registry version 2\)/,
    );
    expect(fs.readFileSync(registry, 'utf8')).toBe(newer);
  });

  it('refuses to replace a registry it could not read, and writes nothing', () => {
    const content = `${JSON.stringify({ version: 1, files: [{ path: '/a/AGENTS.md', created: true }] })}\n`;
    write(registry, content);
    const target = path.resolve(path.join(home, 'AGENTS.md'));
    readFault.file = registry;
    readFault.code = 'EBUSY';
    let error: string | undefined;
    try {
      error = recordNoteFiles(registry, [{ path: target, status: 'created' }]);
    } finally {
      readFault.file = undefined;
    }
    expect(error?.startsWith('could not read agent note files in ')).toBe(true);
    expect(error).toContain('EBUSY');
    expect(fs.readFileSync(registry, 'utf8')).toBe(content);
  });

  it('reads a registry that is JSON but not this shape as empty too', () => {
    // Every one of these parses. A `created` of "yes", a `path` that is a
    // number, an `exclude` missing its `line`, an entry that is not an object,
    // a `files` that is not an array, and a file that is not an object at all:
    // none is a record a removal could act on, so the whole file reads as no
    // registry — the same answer a torn file gives — rather than half-trusting
    // the entries that did look right.
    const foreign: unknown[] = [
      { version: 1, files: [{ path: '/a/AGENTS.md', created: 'yes' }] },
      { version: 1, files: [{ path: 42, created: true }] },
      { version: 1, files: [{ path: '/a/AGENTS.md', created: true, exclude: { file: 'x' } }] },
      { version: 1, files: [{ path: '/a/AGENTS.md', created: true, exclude: 'AGENTS.md' }] },
      { version: 1, files: ['AGENTS.md'] },
      { version: 1 },
    ];
    for (const body of foreign) {
      write(registry, `${JSON.stringify(body, null, 2)}\n`);
      expect(readNoteFiles(registry)).toEqual([]);
    }
    for (const body of ['[]', '"AGENTS.md"', 'null', '42']) {
      write(registry, body);
      expect(readNoteFiles(registry)).toEqual([]);
    }
    // A key this build never named is another build's to keep: the entry still
    // reads, and the unknown key is dropped rather than carried into a removal.
    write(
      registry,
      JSON.stringify({
        version: 1,
        written_by: '0.99.99',
        files: [{ path: '/a/AGENTS.md', created: true, from_next_build: true }],
      }),
    );
    expect(readNoteFiles(registry)).toEqual([{ path: '/a/AGENTS.md', created: true }]);
    const target = path.resolve(path.join(home, 'AGENTS.md'));
    recordNoteFiles(registry, [{ path: target, status: 'created' }]);
    expect(readNoteFiles(registry)).toEqual([
      { path: '/a/AGENTS.md', created: true },
      { path: target, created: true },
    ]);
  });
});

describe('a registry Forge cannot write', () => {
  // A folder where the registry file should be: the write and the delete both
  // fail, the way a locked or read-only ~/.forge would make them fail.
  beforeEach(() => fs.mkdirSync(registry, { recursive: true }));

  // Renaming onto that folder is transient contention as far as the atomic
  // writer knows, so it retries through its whole window and then probes for a
  // holder. This file only needs the write to fail, so it asks for a short
  // window: 2.5 s of blocking retries here was what put the suite on the
  // serial-suites list, and nothing else about the failure changes.
  const RETRY_BUDGET_MS = 50;

  it('hands the record failure back to the caller instead of dropping it', () => {
    const target = path.resolve(path.join(home, 'AGENTS.md'));
    const error = recordNoteFiles(registry, [{ path: target, status: 'created' }], RETRY_BUDGET_MS);
    expect(error).toMatch(/^could not record agent note files in /);
    expect(error).toContain(registry);
    if (process.platform === 'win32') {
      // The budget reached the writer: the give-up sentence names the window it
      // actually retried for, not the 2.5 s default. POSIX rename onto a folder
      // fails outright, so there is no retry sentence to check there.
      expect(error).toContain('retried for 50 ms');
    }
  });

  it('ends a removal with a registry-error result the uninstall prints', () => {
    const results = removeRecordedAgentNotes(registry, RETRY_BUDGET_MS);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ path: registry, status: 'registry-error' });
    expect(results[0]?.reason).toBeTruthy();
  });

  it('adds the registry-error after the per-file results of a workspace clean', () => {
    const results = removeWorkspaceAgentNotes([path.join(home, 'repo')], registry, RETRY_BUDGET_MS);
    expect(results.at(-1)).toMatchObject({ path: registry, status: 'registry-error' });
    expect(results.slice(0, -1).every((r) => r.status === 'none')).toBe(true);
  });
});

describe('a registry Forge cannot read', () => {
  // BL-064: the record path refuses rather than overwrite a registry it could not
  // read (055bd324). The two removals must refuse too — rewriting from an empty
  // list deleted the map, orphaning every file it named.
  const recorded = `${JSON.stringify(
    { version: 1, files: [{ path: '/a/AGENTS.md', created: true }] },
    null,
    2,
  )}\n`;
  beforeEach(() => {
    write(registry, recorded);
    readFault.file = registry;
    readFault.code = 'EBUSY';
  });
  afterEach(() => {
    readFault.file = undefined;
  });

  it('refuses a recorded-notes removal and leaves the registry', () => {
    const results = removeRecordedAgentNotes(registry);
    readFault.file = undefined;
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ path: registry, status: 'registry-error' });
    expect(results[0]?.reason).toContain('nothing the registry records was removed');
    expect(results[0]?.reason).toContain('EBUSY');
    expect(fs.readFileSync(registry, 'utf8')).toBe(recorded);
  });

  it('still takes the note out of the workspace file, and leaves the registry', () => {
    const repo = path.join(home, 'repo');
    const agents = write(path.join(repo, 'AGENTS.md'), `own\n\n${note}\n`);
    const results = removeWorkspaceAgentNotes([repo], registry);
    readFault.file = undefined;
    expect(fs.readFileSync(agents, 'utf8')).toBe('own\n');
    expect(results.at(-1)).toMatchObject({ path: registry, status: 'registry-error' });
    expect(results.at(-1)?.reason).toContain('this workspace’s files were cleaned');
    expect(results.at(-1)?.reason).toContain('EBUSY');
    expect(fs.readFileSync(registry, 'utf8')).toBe(recorded);
  });

  it('leaves a newer build’s registry alone in both removals', () => {
    const newer = `${JSON.stringify(
      { version: 2, files: [{ path: '/a/AGENTS.md', created: true, from_next_build: true }] },
      null,
      2,
    )}\n`;
    fs.writeFileSync(registry, newer);
    readFault.file = undefined;
    const recordedResults = removeRecordedAgentNotes(registry);
    expect(recordedResults).toHaveLength(1);
    expect(recordedResults[0]?.reason).toContain('newer Forge');
    expect(fs.readFileSync(registry, 'utf8')).toBe(newer);
    const workspaceResults = removeWorkspaceAgentNotes([path.join(home, 'repo')], registry);
    expect(workspaceResults.at(-1)?.reason).toContain('newer Forge');
    expect(fs.readFileSync(registry, 'utf8')).toBe(newer);
  });

  it('still deletes a torn registry once nothing is left to keep', () => {
    // The documented tolerance stays: a torn file holds no records this build can
    // use, so removing it is right; only a read that failed is a refusal.
    fs.writeFileSync(registry, '{ "version": 1, "files":');
    readFault.file = undefined;
    expect(removeRecordedAgentNotes(registry)).toEqual([]);
    expect(fs.existsSync(registry)).toBe(false);
  });
});

describe('taking the note out of one file', () => {
  it('leaves the owner text byte for byte and drops the blank line above the section', () => {
    const filePath = write(path.join(home, 'AGENTS.md'), `own\n\n${note}\n`);
    expect(removeNoteFromFile(filePath, false)).toEqual({ path: filePath, status: 'removed' });
    expect(fs.readFileSync(filePath, 'utf8')).toBe('own\n');
  });

  it('keeps the owner text on both sides of the section, in the file’s CRLF endings', () => {
    const filePath = write(path.join(home, 'AGENTS.md'), `own\r\n\r\n${noteCrlf}\r\n\r\nmore\r\n`);
    expect(removeNoteFromFile(filePath, false).status).toBe('removed');
    expect(fs.readFileSync(filePath, 'utf8')).toBe(`own\r\n\r\nmore\r\n`);
  });

  it('deletes a file Forge created that holds nothing but the section', () => {
    const filePath = write(path.join(home, 'AGENTS.md'), `${note}\n`);
    expect(removeNoteFromFile(filePath, true).status).toBe('deleted');
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it('deletes a created CLAUDE.md that holds only the @AGENTS.md import', () => {
    const filePath = write(path.join(home, 'CLAUDE.md'), AGENTS_MD_IMPORT_FILE_CONTENT);
    expect(removeNoteFromFile(filePath, true).status).toBe('deleted');
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it('refuses to delete a file it did not create, even one holding only the section', () => {
    const filePath = write(path.join(home, 'AGENTS.md'), `${note}\n`);
    expect(removeNoteFromFile(filePath, false).status).toBe('removed');
    expect(fs.readFileSync(filePath, 'utf8')).toBe('');
  });

  it('leaves a not-created import CLAUDE.md completely alone', () => {
    const filePath = write(path.join(home, 'CLAUDE.md'), AGENTS_MD_IMPORT_FILE_CONTENT);
    expect(removeNoteFromFile(filePath, false).status).toBe('none');
    expect(fs.readFileSync(filePath, 'utf8')).toBe(AGENTS_MD_IMPORT_FILE_CONTENT);
  });

  it('reports a lone marker instead of guessing what it cuts', () => {
    const torn = `own\n\n${AGENT_NOTE_START}\nleftover text to the end`;
    const filePath = write(path.join(home, 'AGENTS.md'), torn);
    const result = removeNoteFromFile(filePath, true);
    expect(result.status).toBe('skipped');
    expect(result.reason).toBe('a lone forge-agent-mesh marker; left as it is');
    expect(fs.readFileSync(filePath, 'utf8')).toBe(torn);
  });

  it('reports a file with no note in it as nothing to do, and does not rewrite it', () => {
    const filePath = write(path.join(home, 'AGENTS.md'), '# Mine\n');
    expect(removeNoteFromFile(filePath, true).status).toBe('none');
    expect(fs.readFileSync(filePath, 'utf8')).toBe('# Mine\n');
  });

  it('refuses to write through a symlink, leaving its target untouched', () => {
    const target = write(path.join(home, 'shared.md'), `own\n\n${note}\n`);
    const link = path.join(home, 'AGENTS.md');
    let madeLink = false;
    try {
      fs.symlinkSync(target, link);
      madeLink = true;
    } catch {
      // Windows without developer mode: a junction cannot point at a file, so
      // only a real symlink can carry the note — skip instead of substituting.
      return;
    }
    expect(madeLink).toBe(true);
    recordNoteFiles(registry, [{ path: link, status: 'unchanged' }]);
    const result = removeNoteFromFile(link, false);
    expect(result.status).toBe('skipped');
    expect(result.reason).toBe('not a regular file');
    expect(fs.readFileSync(target, 'utf8')).toBe(`own\n\n${note}\n`);
    // The entry stays: a file Forge could not clean up is still owed a removal.
    expect(readNoteFiles(registry)).toEqual([{ path: link, created: false }]);
  });

  it('answers nothing to do for a link whose target holds no note', () => {
    const target = write(path.join(home, 'shared.md'), 'own\n');
    const link = path.join(home, 'AGENTS.md');
    try {
      fs.symlinkSync(target, link);
    } catch {
      return; // Windows without developer mode: no symlink to test with.
    }
    expect(removeNoteFromFile(link, false)).toEqual({ path: link, status: 'none' });
    // Nothing is written, so the target keeps its text.
    expect(fs.readFileSync(target, 'utf8')).toBe('own\n');
  });

  it('answers nothing to do when the instruction name is a folder, not a file', () => {
    const dir = path.join(home, 'AGENTS.md');
    fs.mkdirSync(dir);
    expect(removeNoteFromFile(dir, false)).toEqual({ path: dir, status: 'none' });
    expect(fs.existsSync(dir)).toBe(true);
  });
});

describe('cleaning a workspace root', () => {
  it('deletes both files it created there and forgets the registry', () => {
    const root = path.join(home, 'repo');
    const agents = write(path.join(root, 'AGENTS.md'), `${note}\n`);
    const claude = write(path.join(root, 'CLAUDE.md'), AGENTS_MD_IMPORT_FILE_CONTENT);
    recordNoteFiles(registry, [
      { path: agents, status: 'created' },
      { path: claude, status: 'created' },
    ]);
    expect(removeWorkspaceAgentNotes([root], registry).map((r) => r.status)).toEqual([
      'deleted',
      'deleted',
    ]);
    expect(fs.existsSync(agents)).toBe(false);
    expect(fs.existsSync(claude)).toBe(false);
    expect(fs.existsSync(registry)).toBe(false);
  });

  it('removes a section an older Forge wrote and keeps the file it did not create', () => {
    const root = path.join(home, 'repo');
    const agents = write(path.join(root, 'AGENTS.md'), `own\n\n${note}\n`);
    expect(removeWorkspaceAgentNotes([root], registry).map((r) => r.status)).toEqual([
      'removed',
      'none',
    ]);
    expect(fs.readFileSync(agents, 'utf8')).toBe('own\n');
  });

  it('keeps what it could not remove in the registry, with the rest forgotten', () => {
    const root = path.join(home, 'repo');
    const other = write(path.join(home, 'elsewhere.md'), `${note}\n`);
    write(path.join(root, 'AGENTS.md'), `${note}\n`);
    recordNoteFiles(registry, [
      { path: path.join(root, 'AGENTS.md'), status: 'created' },
      { path: other, status: 'created' },
    ]);
    removeWorkspaceAgentNotes([root], registry);
    expect(readNoteFiles(registry)).toEqual([{ path: other, created: true }]);
  });
});

describe('the uninstall sweep over every recorded file', () => {
  it('clears the user-wide copy and the workspace copies, and forgets them', async () => {
    const userClaude = write(path.join(home, '.claude', 'CLAUDE.md'), `mine\n\n${note}\n`);
    const workspaceAgents = write(path.join(home, 'repo', 'AGENTS.md'), `${note}\n`);
    recordNoteFiles(registry, [
      { path: userClaude, status: 'appended' },
      { path: workspaceAgents, status: 'created' },
    ]);

    expect((await runUninstall(home)).map((r) => r.status)).toEqual(['removed', 'deleted']);
    expect(fs.readFileSync(userClaude, 'utf8')).toBe('mine\n');
    expect(fs.existsSync(workspaceAgents)).toBe(false);
    expect(fs.existsSync(registry)).toBe(false);
    // Nothing recorded, so an uninstall run twice says so instead of failing.
    expect(removeRecordedAgentNotes(registry)).toEqual([]);
  });

  it('strips its section from the Antigravity user file and keeps the owner rules', async () => {
    const geminiMd = write(path.join(home, '.gemini', 'config', 'GEMINI.md'), `mine\n\n${note}\n`);
    recordNoteFiles(registry, [{ path: geminiMd, status: 'appended' }]);

    expect((await runUninstall(home)).map((r) => r.status)).toEqual(['removed']);
    expect(fs.readFileSync(geminiMd, 'utf8')).toBe('mine\n');
    // `~/.gemini/config/` is Antigravity's own folder — Forge only ever wrote
    // inside it, so the uninstall leaves the folder and everything else in it.
    expect(fs.statSync(path.dirname(geminiMd)).isDirectory()).toBe(true);
    expect(fs.existsSync(registry)).toBe(false);
  });

  it('deletes an Antigravity file Forge created and left holding only its section', async () => {
    const geminiMd = write(path.join(home, '.gemini', 'config', 'GEMINI.md'), `${note}\n`);
    recordNoteFiles(registry, [{ path: geminiMd, status: 'created' }]);

    expect((await runUninstall(home)).map((r) => r.status)).toEqual(['deleted']);
    expect(fs.existsSync(geminiMd)).toBe(false);
    // Only the file goes: Forge never made the folder, so it does not take it
    // back out either.
    expect(fs.statSync(path.dirname(geminiMd)).isDirectory()).toBe(true);
    expect(fs.existsSync(registry)).toBe(false);
  });

  it('spends the Antigravity entry when the owner deleted the folder already', async () => {
    // The registry names a file whose whole folder is gone. A missing path is
    // as spent as a removed one, so the entry does not outlive the file.
    const geminiMd = path.join(home, '.gemini', 'config', 'GEMINI.md');
    recordNoteFiles(registry, [{ path: geminiMd, status: 'created' }]);

    expect((await runUninstall(home)).map((r) => r.status)).toEqual(['none']);
    expect(fs.existsSync(registry)).toBe(false);
  });
});
