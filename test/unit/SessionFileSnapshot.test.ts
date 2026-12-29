import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getLogger } from '../../src/util/logger';
import {
  noteSessionLogAppended,
  SESSION_FILE_SNAPSHOT_MAX_AGE_MS,
  SessionFileSnapshot,
} from '../../src/backend/sessionFileSnapshot';

/** Real fs I/O runs on the thread pool, so every wait names its deadline. */
const WAIT = { timeout: 5_000 } as const;

let dir: string;
let clock: number;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-snapshot-'));
  clock = 1_700_000_000_000;
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const dayOf = (mtimeMs: number): string => new Date(mtimeMs).toISOString().slice(0, 10);

function snapshot(): SessionFileSnapshot {
  return new SessionFileSnapshot({ sessionsDir: dir, now: () => clock, dayOf });
}

function names(entries: readonly { path: string }[]): string[] {
  return entries.map((entry) => path.basename(entry.path)).sort();
}

function write(name: string): void {
  fs.writeFileSync(path.join(dir, name), '{}\n');
}

/** Lets the settled promise handlers of a finished refresh run (a macrotask, not a timed sleep). */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function eacces(): Error {
  return Object.assign(new Error('denied'), { code: 'EACCES' });
}

describe('SessionFileSnapshot', () => {
  it('a cold read scans synchronously, so the first answer is never empty', () => {
    write('a.jsonl');
    write('notes.txt');
    const readdir = vi.spyOn(fs.promises, 'readdir');
    expect(names(snapshot().files())).toEqual(['a.jsonl']);
    expect(readdir).not.toHaveBeenCalled();
  });

  it('each entry carries the local day of its mtime, computed by the injected day function', () => {
    write('a.jsonl');
    const listing = snapshot();
    const [entry] = listing.files();
    expect(entry?.day).toBe(dayOf(fs.statSync(path.join(dir, 'a.jsonl')).mtimeMs));
  });

  it('a stale snapshot triggers exactly one refresh, however many reads happen meanwhile', async () => {
    write('a.jsonl');
    const listing = snapshot();
    listing.files();
    const readdir = vi.spyOn(fs.promises, 'readdir');
    write('b.jsonl');

    clock += SESSION_FILE_SNAPSHOT_MAX_AGE_MS;
    for (let i = 0; i < 5; i++) listing.files();
    expect(readdir).toHaveBeenCalledTimes(1);

    await vi.waitFor(() => {
      expect(names(listing.files())).toEqual(['a.jsonl', 'b.jsonl']);
    }, WAIT);
    // Landed at the new clock, so the next read is fresh and starts no refresh.
    listing.files();
    expect(readdir).toHaveBeenCalledTimes(1);
  });

  it('reads during a refresh return the old snapshot, and a new file shows up after it lands', async () => {
    write('a.jsonl');
    const listing = snapshot();
    listing.files();

    write('b.jsonl');
    clock += SESSION_FILE_SNAPSHOT_MAX_AGE_MS;
    expect(names(listing.files())).toEqual(['a.jsonl']);

    await vi.waitFor(() => {
      expect(names(listing.files())).toEqual(['a.jsonl', 'b.jsonl']);
    }, WAIT);
  });

  it('a file deleted before the refresh lands is dropped by it', async () => {
    write('a.jsonl');
    write('b.jsonl');
    const listing = snapshot();
    listing.files();

    fs.rmSync(path.join(dir, 'b.jsonl'));
    clock += SESSION_FILE_SNAPSHOT_MAX_AGE_MS;
    listing.files();
    await vi.waitFor(() => {
      expect(names(listing.files())).toEqual(['a.jsonl']);
    }, WAIT);
  });

  it('a clock that goes backwards counts as stale, so the listing cannot freeze', async () => {
    write('a.jsonl');
    const listing = snapshot();
    listing.files();
    write('b.jsonl');
    clock -= 1;
    listing.files();
    await vi.waitFor(() => {
      expect(names(listing.files())).toEqual(['a.jsonl', 'b.jsonl']);
    }, WAIT);
  });

  it('rescanSync replaces the snapshot at once, for callers that must see a file written a moment ago', () => {
    write('a.jsonl');
    const listing = snapshot();
    listing.files();
    write('b.jsonl');
    expect(names(listing.rescanSync())).toEqual(['a.jsonl', 'b.jsonl']);
    expect(names(listing.files())).toEqual(['a.jsonl', 'b.jsonl']);
  });

  it('a missing folder lists nothing, cold and after a refresh', async () => {
    const readdir = vi.spyOn(fs.promises, 'readdir');
    const listing = new SessionFileSnapshot({
      sessionsDir: path.join(dir, 'absent'),
      now: () => clock,
      dayOf,
    });
    expect(listing.files()).toEqual([]);
    clock += SESSION_FILE_SNAPSHOT_MAX_AGE_MS;
    expect(listing.files()).toEqual([]);
    await vi.waitFor(() => {
      expect(readdir).toHaveBeenCalledTimes(1);
    }, WAIT);
    expect(listing.files()).toEqual([]);
  });

  it('a refresh that fails with a real error keeps the previous listing, then a later one lands', async () => {
    write('a.jsonl');
    const listing = snapshot();
    listing.files();
    write('b.jsonl');
    const readdir = vi.spyOn(fs.promises, 'readdir').mockRejectedValueOnce(eacces());

    clock += SESSION_FILE_SNAPSHOT_MAX_AGE_MS;
    expect(names(listing.files())).toEqual(['a.jsonl']);
    await vi.waitFor(() => {
      expect(readdir).toHaveBeenCalledTimes(1);
    }, WAIT);
    // A failed scan is not an empty folder: the old listing stays. The failure backs off one
    // max age, so the next read after that retries and lands.
    await settle();
    clock += SESSION_FILE_SNAPSHOT_MAX_AGE_MS;
    listing.files();
    await vi.waitFor(() => {
      expect(names(listing.files())).toEqual(['a.jsonl', 'b.jsonl']);
    }, WAIT);
  });

  it('a folder that stays unreadable is retried once per max age, and logged once', async () => {
    write('a.jsonl');
    const listing = snapshot();
    listing.files();
    const warn = vi.spyOn(getLogger(), 'warn');
    const readdir = vi.spyOn(fs.promises, 'readdir').mockRejectedValue(eacces());

    for (let cycle = 1; cycle <= 3; cycle++) {
      clock += SESSION_FILE_SNAPSHOT_MAX_AGE_MS;
      expect(names(listing.files())).toEqual(['a.jsonl']);
      await vi.waitFor(() => {
        expect(readdir).toHaveBeenCalledTimes(cycle);
      }, WAIT);
      await settle();
      // Inside the same max age: no new read.
      listing.files();
      expect(readdir).toHaveBeenCalledTimes(cycle);
    }
    expect(names(listing.files())).toEqual(['a.jsonl']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('could not read session folder');
  });

  it('a persistent read error logs once more when its text changes, and once on recovery', async () => {
    write('a.jsonl');
    const listing = snapshot();
    listing.files();
    const warn = vi.spyOn(getLogger(), 'warn');
    const info = vi.spyOn(getLogger(), 'info');
    const readdir = vi
      .spyOn(fs.promises, 'readdir')
      .mockRejectedValueOnce(eacces())
      .mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));

    for (const cycle of [1, 2]) {
      clock += SESSION_FILE_SNAPSHOT_MAX_AGE_MS;
      listing.files();
      await vi.waitFor(() => {
        expect(readdir).toHaveBeenCalledTimes(cycle);
      }, WAIT);
      await settle();
    }
    expect(warn).toHaveBeenCalledTimes(2);

    clock += SESSION_FILE_SNAPSHOT_MAX_AGE_MS;
    listing.files();
    await vi.waitFor(() => {
      expect(info).toHaveBeenCalledTimes(1);
    }, WAIT);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('a cold read of a folder that cannot be read answers empty, and is not scanned again inside the max age', () => {
    const notAFolder = path.join(dir, 'not-a-folder');
    fs.writeFileSync(notAFolder, '');
    const warn = vi.spyOn(getLogger(), 'warn');
    const listing = new SessionFileSnapshot({ sessionsDir: notAFolder, now: () => clock, dayOf });
    expect(listing.files()).toEqual([]);
    expect(listing.files()).toEqual([]);
    expect(listing.rescanSync()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('a refresh that started before an append keeps the appended file when it lands', async () => {
    write('a.jsonl');
    const listing = snapshot();
    listing.files();

    // The refresh reads the folder listing now, and its stats wait until released:
    // the listing it lands therefore cannot see new.jsonl.
    const realReaddir = fs.promises.readdir;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(fs.promises, 'readdir').mockImplementationOnce((async (dirPath: fs.PathLike) => {
      const found = await realReaddir(dirPath);
      await gate;
      return found;
    }) as typeof realReaddir);

    clock += SESSION_FILE_SNAPSHOT_MAX_AGE_MS;
    const revision = listing.revision;
    listing.files();
    write('new.jsonl');
    noteSessionLogAppended(path.join(dir, 'new.jsonl'));
    expect(names(listing.files())).toEqual(['a.jsonl', 'new.jsonl']);

    release();
    // One bump for the noted append, one for the refresh that landed.
    await vi.waitFor(() => {
      expect(listing.revision).toBe(revision + 2);
    }, WAIT);
    expect(names(listing.files())).toEqual(['a.jsonl', 'new.jsonl']);
  });

  it('a refresh that started before a failed sync read does not land after it, so no false "readable again"', async () => {
    write('a.jsonl');
    const listing = snapshot();
    listing.files();
    const info = vi.spyOn(getLogger(), 'info');
    const moved = `${dir}-moved`;
    try {
      // The refresh lists the folder, then its stat of a.jsonl waits until released.
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let statCalled = false;
      let statDone = false;
      vi.spyOn(fs.promises, 'stat').mockImplementationOnce(async (_filePath: fs.PathLike) => {
        statCalled = true;
        await gate;
        const stat = fs.statSync(path.join(moved, 'a.jsonl'));
        statDone = true;
        return stat;
      });
      clock += SESSION_FILE_SNAPSHOT_MAX_AGE_MS;
      listing.files();
      await vi.waitFor(() => {
        expect(statCalled).toBe(true);
      }, WAIT);

      // The folder turns into a file, so a newer sync read of it fails (ENOTDIR).
      fs.renameSync(dir, moved);
      fs.writeFileSync(dir, 'not a folder\n');
      listing.rescanSync();

      release();
      await vi.waitFor(() => {
        expect(statDone).toBe(true);
      }, WAIT);
      await settle();
      expect(info).not.toHaveBeenCalledWith(expect.stringContaining('readable again'));
    } finally {
      fs.rmSync(dir, { force: true });
      if (fs.existsSync(moved)) fs.renameSync(moved, dir);
    }
  });

  it('noteAppended re-stats the appended file at once, with no refresh', () => {
    write('a.jsonl');
    const listing = snapshot();
    listing.files();
    const readdir = vi.spyOn(fs.promises, 'readdir');

    fs.appendFileSync(path.join(dir, 'a.jsonl'), 'x\n');
    listing.noteAppended(path.join(dir, 'a.jsonl'));
    expect(listing.files().map((entry) => entry.size)).toEqual([5]);
    expect(readdir).not.toHaveBeenCalled();
  });

  it('an append announced under a non-normalised path replaces the entry instead of duplicating it', () => {
    write('a.jsonl');
    const listing = snapshot();
    listing.files();
    fs.appendFileSync(path.join(dir, 'a.jsonl'), 'x\n');

    listing.noteAppended(`${dir}${path.sep}.${path.sep}a.jsonl`);
    expect(listing.files()).toHaveLength(1);
    expect(listing.files()[0]?.size).toBe(5);
  });

  it('noteSessionLogAppended adds a new log to a live listing of its folder, and ignores other folders', () => {
    const listing = snapshot();
    expect(listing.files()).toEqual([]);
    write('new.jsonl');
    noteSessionLogAppended(path.join(dir, 'new.jsonl'));
    noteSessionLogAppended(path.join(os.tmpdir(), 'elsewhere-not-ours.jsonl'));
    expect(names(listing.files())).toEqual(['new.jsonl']);
  });
});
