/**
 * `prepareRunFolders` makes five folders under a fresh run id. When one of them is
 * refused half way through, the caller never receives `folders`, so it cannot clean
 * up what this call already made — and a half-built run folder is an orphan no
 * manifest describes and no tool result names. 2026-12-12: the removal now happens
 * inside `prepareRunFolders` itself, and only for the run dir it created.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendRunNotes, prepareRunFolders, writeRunNotes } from '../../src/tools/media/mediaRun';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-media-run-folders-'));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const SUBFOLDERS = ['temp', 'input', 'output', 'user', 'logs'];

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

describe('prepareRunFolders', () => {
  it('creates every sub-folder the adapters insist on', async () => {
    const folders = await prepareRunFolders({ output_dir: 'media' }, 'music', root, 'm-complete');
    expect(folders.runDir).toBe(path.resolve(root, 'media', 'music', 'm-complete'));
    for (const name of SUBFOLDERS) {
      expect(
        (await fs.stat(path.join(folders.runDir, name))).isDirectory(),
        `${name} must exist as a folder for the adapter`,
      ).toBe(true);
    }
    expect((await fs.stat(folders.inputDir)).isDirectory()).toBe(true);
    expect((await fs.stat(folders.outputDir)).isDirectory()).toBe(true);
  });

  it('removes the half-built run folder when a later sub-folder is refused', async () => {
    const runDir = path.resolve(root, 'media', 'music', 'm-half-built');
    // An earlier run of the same kind, to prove the cleanup reaches no further than
    // the folder this call made.
    const earlier = path.resolve(root, 'media', 'music', 'm-earlier');
    await fs.mkdir(path.join(earlier, 'output'), { recursive: true });
    await fs.writeFile(path.join(earlier, 'output', 'track.mp3'), 'bytes', 'utf8');
    // `logs` is the step that fails: a file sits where the folder has to go, and
    // `mkdir` refuses an existing file even with `recursive: true`. The four folders
    // made before it are the state nothing else can clean up.
    await fs.mkdir(runDir, { recursive: true });
    await fs.writeFile(path.join(runDir, 'logs'), 'not a folder', 'utf8');

    await expect(
      prepareRunFolders({ output_dir: 'media' }, 'music', root, 'm-half-built'),
    ).rejects.toThrow(/EEXIST/);

    expect(await exists(runDir), 'the half-built run folder was left behind').toBe(false);
    // Only the run dir went: the kind folder and the runs before it are untouched.
    expect(await exists(path.resolve(root, 'media', 'music'))).toBe(true);
    expect(await fs.readFile(path.join(earlier, 'output', 'track.mp3'), 'utf8')).toBe('bytes');
  });

  it('refuses a run id the adapter would not accept, before making anything', async () => {
    await expect(
      prepareRunFolders({ output_dir: 'media' }, 'music', root, 'bad id'),
    ).rejects.toThrow(/not one the adapter will accept/);
    expect(await exists(path.resolve(root, 'media'))).toBe(false);
  });
});

/**
 * `render-notes.txt` has two writers: the stage that owns the run's report list,
 * and whatever happens after the child is gone (a delivery report). The second
 * must add to the file, not replace it — losing a run's caption and tempo notes
 * to say "the clip reached two chats" is the worse bug.
 */
describe('appendRunNotes', () => {
  const notesFile = (dir: string): string => path.join(dir, 'render-notes.txt');

  it('adds to what is already there, in order', async () => {
    const dir = path.join(root, 'm-notes');
    await fs.mkdir(dir, { recursive: true });
    await writeRunNotes(dir, [
      'Tempo: automatic, nothing was given.',
      'Lyrics: none: instrumental',
    ]);
    await appendRunNotes(dir, ['Delivery: the clip was queued to 1 remote chat(s) at X.']);
    const text = await fs.readFile(notesFile(dir), 'utf8');
    expect(text.split('\n')).toEqual([
      'Tempo: automatic, nothing was given.',
      'Lyrics: none: instrumental',
      'Delivery: the clip was queued to 1 remote chat(s) at X.',
      '',
    ]);
  });

  it('creates the file when there were no notes, and never repeats a line', async () => {
    const dir = path.join(root, 'm-notes-new');
    await fs.mkdir(dir, { recursive: true });
    await appendRunNotes(dir, ['Delivery: nothing queued.']);
    await appendRunNotes(dir, ['Delivery: nothing queued.', '  ']);
    expect(await fs.readFile(notesFile(dir), 'utf8')).toBe('Delivery: nothing queued.\n');
  });

  it('writes nothing at all when there is nothing to add', async () => {
    const dir = path.join(root, 'm-notes-empty');
    await fs.mkdir(dir, { recursive: true });
    await appendRunNotes(dir, []);
    expect(await exists(notesFile(dir))).toBe(false);
  });
});
