import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  exchangeLogPaths,
  latestStates,
  readEvents,
  type ExchangeEvent,
  type ExchangeLogDeps,
  type ExchangeLogPaths,
} from '../../src/agentMesh/state/exchangeLog';
import {
  MESH_MAINTENANCE_INTERVAL_MS,
  runMeshMaintenance,
} from '../../src/agentMesh/state/meshMaintenance';
import {
  pruneStaleVerdicts,
  verdictArtifactPath,
  WAITING_VERDICT_MAX_AGE_MS,
} from '../../src/agentMesh/state/verdictArtifact';
import type { HostId } from '../../src/agentMesh/state/hostIdentity';

let root: string;
let paths: ExchangeLogPaths;

function makeHost(pid: number, startedAt: number, alivePids: Set<number>): ExchangeLogDeps {
  return {
    selfPid: pid,
    isAlive: (p) => alivePids.has(p),
    isHostAlive: (h: HostId) => alivePids.has(h.pid),
    processStartMs: (p) => (alivePids.has(p) ? startedAt : undefined),
    lockTimeoutMs: 300,
  };
}

/** Write the log directly: this test is about what compaction keeps, and
 *  appending 200+ exchanges one at a time would spend its time on the lock. */
function writeLog(events: Omit<ExchangeEvent, 'seq'>[]): void {
  const rows = events.map((event, index) => JSON.stringify({ ...event, seq: index + 1 }));
  fs.writeFileSync(paths.log, `${rows.join('\n')}\n`);
}

function completedRow(exchangeId: string, ts: number): Omit<ExchangeEvent, 'seq'> {
  return {
    eventId: `done-${exchangeId}`,
    ts,
    exchangeId,
    workspace: '/ws',
    from: 'codex',
    to: 'forge',
    type: 'state',
    state: 'completed',
  };
}

function writeVerdict(exchangeId: string, mtimeMs: number): string {
  const file = verdictArtifactPath(root, exchangeId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `answer for ${exchangeId}`);
  fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  return file;
}

const DAY_MS = 24 * 60 * 60_000;

beforeEach(async () => {
  root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'forge-mesh-maintenance-'));
  paths = exchangeLogPaths(root);
});

afterEach(async () => {
  await fs.promises.rm(root, { recursive: true, force: true });
});

describe('mesh maintenance (BL-058, BL-059)', () => {
  it('prunes a retained answer nobody acknowledged past the announce window, and its exchange then leaves the log', async () => {
    const now = Date.now();
    // One exchange per slot past the last-N cap, oldest first, all older than
    // the 24 h TTL, so compaction would drop the two outside the cap.
    const ids = Array.from({ length: 202 }, (_, i) => `x${String(i).padStart(3, '0')}`);
    writeLog(ids.map((id, i) => completedRow(id, now - 2 * DAY_MS + i)));
    const stale = writeVerdict('x000', now - WAITING_VERDICT_MAX_AGE_MS - 60_000);

    const result = await runMeshMaintenance(root, makeHost(1, 1000, new Set([1])), now);

    expect(result.removedVerdicts).toBe(1);
    expect(fs.existsSync(stale)).toBe(false);
    const states = latestStates(readEvents(paths.log));
    // The artifact interlock is what kept x000 alive outside last-N; with the
    // file gone the exchange goes with it, while the newest stay.
    expect(states.has('x000')).toBe(false);
    expect(states.has('x001')).toBe(false);
    expect(states.get('x201')).toBe('completed');
    expect(result.removedExchanges).toBeGreaterThanOrEqual(2);
  });

  it('keeps a fresh retained answer and lets it pin its exchange past last-N', async () => {
    const now = Date.now();
    const ids = Array.from({ length: 202 }, (_, i) => `x${String(i).padStart(3, '0')}`);
    writeLog(ids.map((id, i) => completedRow(id, now - 2 * DAY_MS + i)));
    const fresh = writeVerdict('x000', now - 60_000);

    const result = await runMeshMaintenance(root, makeHost(1, 1000, new Set([1])), now);

    expect(result.removedVerdicts).toBe(0);
    expect(fs.existsSync(fresh)).toBe(true);
    const states = latestStates(readEvents(paths.log));
    expect(states.get('x000')).toBe('completed'); // pinned by its unread answer
    expect(states.has('x001')).toBe(false); // same age, no answer, dropped
  });

  it('gives a non-terminal exchange past its deadline the timeout row compaction writes', async () => {
    const now = Date.now();
    writeLog([
      {
        eventId: 'created-1',
        ts: now - 2 * DAY_MS,
        exchangeId: 'stuck',
        workspace: '/ws',
        from: 'codex',
        to: 'forge',
        type: 'state',
        state: 'created',
      },
      {
        eventId: 'accepted-1',
        ts: now - 2 * DAY_MS,
        exchangeId: 'stuck',
        workspace: '/ws',
        from: 'codex',
        to: 'forge',
        type: 'state',
        state: 'accepted',
      },
    ]);

    await runMeshMaintenance(root, makeHost(1, 1000, new Set([1])), now);

    // Without a caller this exchange read as `running` forever: the M8 timeout
    // row only ever gets written by compaction.
    expect(latestStates(readEvents(paths.log)).get('stuck')).toBe('timeout');
  });

  it('pruneStaleVerdicts leaves a folder that does not exist alone', () => {
    expect(pruneStaleVerdicts(path.join(root, 'nowhere'))).toBe(0);
  });

  it('runs often enough to bound a 24 h log, but not every minute', () => {
    expect(MESH_MAINTENANCE_INTERVAL_MS).toBeGreaterThan(60_000);
    expect(MESH_MAINTENANCE_INTERVAL_MS).toBeLessThanOrEqual(DAY_MS);
  });
});
