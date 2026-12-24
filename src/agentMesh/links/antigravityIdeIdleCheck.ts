/**
 * Guard against writing a headless turn into an Antigravity IDE chat that is
 * mid-turn or waiting on its own exchange.
 *
 * Measured 2026-12-24: an idle open IDE chat has quiet `.db` and transcript
 * files, whereas an active turn keeps updating them. Before a direct headless
 * run into the IDE store:
 * 1. Refuse when the exchange log holds an unfinished exchange sent by this
 *    IDE session (it should be answered with `forge.sh reply`).
 * 2. Otherwise wait until `.db`, `-wal` and transcript files have been
 *    unchanged for 20 s, at most 10 minutes, stopping immediately on abort.
 */
import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isTerminal } from '../state/deliveryState';
import { latestStates, readEvents } from '../state/exchangeLog';
import { isMissingPath } from '../../util/errorCode';

export const IDE_IDLE_QUIET_MS = 20_000;
export const IDE_IDLE_WAIT_MAX_MS = 10 * 60_000;
const IDE_IDLE_POLL_MS = 1_000;

export interface IdeIdleCheckDeps {
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readFileMtimes?: (sessionId: string, storeName: string) => Promise<number[]>;
  home?: string;
}

export type IdeIdleCheckResult = { ok: true } | { ok: false; error: string };

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

async function defaultReadFileMtimes(
  sessionId: string,
  storeName: string,
  home: string = os.homedir(),
): Promise<number[]> {
  const storeRoot = path.join(home, '.gemini', storeName);
  const candidates = [
    path.join(storeRoot, 'conversations', `${sessionId}.db`),
    path.join(storeRoot, 'conversations', `${sessionId}.db-wal`),
    path.join(storeRoot, 'conversations', `${sessionId}-wal`),
    path.join(storeRoot, 'conversations', `${sessionId}.jsonl`),
    path.join(storeRoot, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl'),
    path.join(storeRoot, 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl'),
  ];
  const mtimes: number[] = [];
  for (const filePath of candidates) {
    try {
      const stat = await fsp.stat(filePath);
      mtimes.push(stat.mtimeMs);
    } catch (error) {
      if (!isMissingPath(error)) throw error;
    }
  }
  return mtimes;
}

function findUnfinishedSentExchange(logPath: string, sessionId: string): string | undefined {
  const events = readEvents(logPath);
  const states = latestStates(events);
  for (const event of events) {
    if (event.senderSessionId !== sessionId) continue;
    const state = states.get(event.exchangeId);
    if (state !== undefined && !isTerminal(state)) return event.exchangeId;
  }
  return undefined;
}

/** Verify an Antigravity IDE conversation is not waiting on an unfinished
 *  exchange it sent, and wait until its conversation files have been quiet
 *  for `IDE_IDLE_QUIET_MS` (up to `IDE_IDLE_WAIT_MAX_MS`). */
export async function waitForAntigravityIdeIdle(options: {
  sessionId: string;
  storeName: string;
  logPath: string;
  signal: AbortSignal;
  deps?: IdeIdleCheckDeps;
}): Promise<IdeIdleCheckResult> {
  const { sessionId, storeName, logPath, signal, deps } = options;
  const unfinished = findUnfinishedSentExchange(logPath, sessionId);
  if (unfinished !== undefined) {
    return {
      ok: false,
      error:
        `Antigravity IDE session ${sessionId} is waiting on unfinished exchange ${unfinished}; ` +
        'nothing was written. Answer it with forge.sh reply instead.',
    };
  }
  const now = deps?.now ?? Date.now;
  const sleep = deps?.sleep ?? defaultSleep;
  const readFileMtimes =
    deps?.readFileMtimes ??
    ((id: string, store: string) => defaultReadFileMtimes(id, store, deps?.home));
  const deadline = now() + IDE_IDLE_WAIT_MAX_MS;

  for (;;) {
    if (signal.aborted) {
      return {
        ok: false,
        error: `Aborted while waiting for Antigravity IDE session ${sessionId} to become idle.`,
      };
    }
    const mtimes = await readFileMtimes(sessionId, storeName);
    if (mtimes.length === 0) return { ok: true };
    const newest = Math.max(...mtimes);
    const current = now();
    const quietFor = current - newest;
    if (quietFor >= IDE_IDLE_QUIET_MS) return { ok: true };
    if (current >= deadline) {
      return {
        ok: false,
        error:
          `Antigravity IDE session ${sessionId} stayed active for 10 minutes; nothing was written. ` +
          'Post to the agent board (forge.sh board post) instead.',
      };
    }
    const remainingQuiet = IDE_IDLE_QUIET_MS - quietFor;
    const remainingDeadline = deadline - current;
    const waitMs = Math.max(0, Math.min(IDE_IDLE_POLL_MS, remainingQuiet, remainingDeadline));
    await sleep(waitMs, signal);
  }
}
