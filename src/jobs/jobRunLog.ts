import * as fs from 'fs';
import * as path from 'path';
import { acquireLock, releaseLock } from '../agentMesh/state/lock';
import { getHostIdentity, type HostLivenessDeps } from '../agentMesh/state/hostIdentity';
import { RunRowSchema, type RunRow, type RunRowInput } from './jobSchema';
import { getLogger } from '../util/logger';

/** No await under this lock: same-process and cross-window writers serialize. */
export function withRunLogLock<T>(
  root: string,
  id: string,
  action: (file: string) => T,
  deps: HostLivenessDeps = {},
): T {
  const directory = path.join(root, 'runs');
  fs.mkdirSync(directory, { recursive: true });
  const lock = path.join(directory, `${id}.append.lock`);
  const holder = getHostIdentity(deps);
  acquireLock(lock, holder, deps, Date.now() + 5_000);
  try {
    return action(path.join(directory, `${id}.jsonl`));
  } finally {
    releaseLock(lock, holder);
  }
}

export function appendRunRowOnce(
  root: string,
  id: string,
  row: RunRowInput,
  exists: () => boolean,
  sync: (fd: number) => void = fs.fsyncSync,
): boolean {
  const parsed = RunRowSchema.parse(row);
  return withRunLogLock(root, id, (file) => {
    if (!exists()) return false;
    let raw = '';
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (
      parsed.run_id &&
      raw.split('\n').some((line) => {
        try {
          return RunRowSchema.parse(JSON.parse(line)).run_id === parsed.run_id;
        } catch {
          return false;
        } // Same torn/malformed row policy as readRuns.
      })
    ) {
      const existing = fs.openSync(file, 'r+');
      try {
        sync(existing);
      } finally {
        fs.closeSync(existing);
      }
      return false;
    }
    const handle = fs.openSync(file, 'a');
    try {
      // Separate a torn last row from the new complete row; never concatenate JSON.
      const bytes = Buffer.from(
        `${raw && !raw.endsWith('\n') ? '\n' : ''}${JSON.stringify(parsed)}\n`,
      );
      let written = 0;
      while (written < bytes.length)
        written += fs.writeSync(handle, bytes, written, bytes.length - written);
      sync(handle);
    } finally {
      fs.closeSync(handle);
    }
    return true;
  });
}

export async function readRunRows(root: string, id: string): Promise<RunRow[]> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(path.join(root, 'runs', `${id}.jsonl`), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const rows: RunRow[] = [];
  for (const [index, line] of raw.split('\n').entries()) {
    if (!line.trim()) continue;
    try {
      rows.push(RunRowSchema.parse(JSON.parse(line)));
    } catch (error) {
      getLogger().warn(
        `[JobStore] skipped malformed run row ${id}.jsonl:${index + 1}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return rows;
}
