import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  noteSessionLogAppended,
  SESSION_FILE_SNAPSHOT_MAX_AGE_MS,
  SessionFileSnapshot,
} from '../../src/backend/sessionFileSnapshot';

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

function snapshot(): SessionFileSnapshot {
  return new SessionFileSnapshot({ sessionsDir: dir, now: () => clock });
}

function names(entries: readonly { path: string }[]): string[] {
  return entries.map((entry) => path.basename(entry.path)).sort();
}

function write(name: string): void {
  fs.writeFileSync(path.join(dir, name), '{}\n');
}

describe('SessionFileSnapshot', () => {
  it('a cold read scans synchronously, so the first answer is never empty', () => {
    write('a.jsonl');
    write('notes.txt');
    const readdir = vi.spyOn(fs.promises, 'readdir');
    expect(names(snapshot().files())).toEqual(['a.jsonl']);
    expect(readdir).not.toHaveBeenCalled();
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

    await vi.waitFor(() => expect(names(listing.files())).toEqual(['a.jsonl', 'b.jsonl']));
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

    await vi.waitFor(() => expect(names(listing.files())).toEqual(['a.jsonl', 'b.jsonl']));
  });

  it('a file deleted before the refresh lands is dropped by it', async () => {
    write('a.jsonl');
    write('b.jsonl');
    const listing = snapshot();
    listing.files();

    fs.rmSync(path.join(dir, 'b.jsonl'));
    clock += SESSION_FILE_SNAPSHOT_MAX_AGE_MS;
    listing.files();
    await vi.waitFor(() => expect(names(listing.files())).toEqual(['a.jsonl']));
  });

  it('a clock that goes backwards counts as stale, so the listing cannot freeze', async () => {
    write('a.jsonl');
    const listing = snapshot();
    listing.files();
    write('b.jsonl');
    clock -= 1;
    listing.files();
    await vi.waitFor(() => expect(names(listing.files())).toEqual(['a.jsonl', 'b.jsonl']));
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
    });
    expect(listing.files()).toEqual([]);
    clock += SESSION_FILE_SNAPSHOT_MAX_AGE_MS;
    expect(listing.files()).toEqual([]);
    await vi.waitFor(() => expect(readdir).toHaveBeenCalledTimes(1));
    expect(listing.files()).toEqual([]);
  });

  it('a refresh that fails with a real error keeps the previous listing, then a later one lands', async () => {
    write('a.jsonl');
    const listing = snapshot();
    listing.files();
    write('b.jsonl');
    const readdir = vi
      .spyOn(fs.promises, 'readdir')
      .mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));

    clock += SESSION_FILE_SNAPSHOT_MAX_AGE_MS;
    expect(names(listing.files())).toEqual(['a.jsonl']);
    await vi.waitFor(() => expect(readdir).toHaveBeenCalledTimes(1));
    // A failed scan is not an empty folder: the old listing stays, and the next stale read retries.
    await vi.waitFor(() => {
      expect(names(listing.files())).toEqual(['a.jsonl', 'b.jsonl']);
    });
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

  it('noteSessionLogAppended adds a new log to a live listing of its folder, and ignores other folders', () => {
    const listing = snapshot();
    expect(listing.files()).toEqual([]);
    write('new.jsonl');
    noteSessionLogAppended(path.join(dir, 'new.jsonl'));
    noteSessionLogAppended(path.join(os.tmpdir(), 'elsewhere-not-ours.jsonl'));
    expect(names(listing.files())).toEqual(['new.jsonl']);
  });
});
