import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// One path in the workspace is made unreadable by the mock below, so the test
// proves the rule on every host: reading a file back can fail with EACCES for
// reasons that have nothing to do with the checkpoint, and on Windows no real
// filesystem state produces that failure on demand.
const UNREADABLE_NAME = 'unreadable.txt';
const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });

vi.mock('../../src/checkpoint/MemoryCheckpointState', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../../src/checkpoint/MemoryCheckpointState')>();
  return {
    ...original,
    fingerprintMemoryState: (target: string) => {
      if (path.basename(target) === UNREADABLE_NAME) throw denied;
      return original.fingerprintMemoryState(target);
    },
  };
});

import { CheckpointStack } from '../../src/checkpoint/CheckpointStack';
import { getLogger } from '../../src/util/logger';

describe('checkpoint commit when one snapshot cannot be read back', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-checkpoint-commit-'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('keeps the turn recorded and names the path it could not fingerprint', async () => {
    const unreadable = path.join(root, UNREADABLE_NAME);
    const readable = path.join(root, 'readable.txt');
    fs.writeFileSync(unreadable, 'before');
    fs.writeFileSync(readable, 'before');

    const checkpoints = new CheckpointStack();
    const session = checkpoints.beginTurn('turn-unreadable');
    session.snapshotBefore(unreadable);
    session.snapshotBefore(readable);
    fs.writeFileSync(unreadable, 'after');
    fs.writeFileSync(readable, 'after');
    const warning = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);

    // The failure of one fingerprint must not cost the turn its Undo entry:
    // commit records the rest and reports the path it could not check.
    checkpoints.commitTurn(session);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining(unreadable));
    expect(checkpoints.canUndo()).toBe(true);

    // Undo still refuses rather than restoring over a path it cannot verify,
    // and the refusal names the path it has no metadata for.
    const refusal = await checkpoints.undo().catch((err: unknown) => err);
    expect(refusal).toBeInstanceOf(AggregateError);
    const reasons = (refusal as AggregateError).errors.map((reason) => String(reason)).join('\n');
    expect(reasons).toContain('has no conflict metadata');
    expect(reasons).toContain(unreadable);
    expect(fs.readFileSync(readable, 'utf8')).toBe('after');
  });
});
