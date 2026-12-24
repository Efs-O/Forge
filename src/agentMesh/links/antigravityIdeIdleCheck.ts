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
import { isMissingPath } from '../../util/errorCode';
import { busPaths } from '../bus/agentBus';
import { clientCommand } from '../bus/busContent';
import { isTerminal } from '../state/deliveryState';
import { latestStates, readEvents } from '../state/exchangeLog';

export const IDE_IDLE_QUIET_MS = 20_000;
export const IDE_IDLE_WAIT_MAX_MS = 10 * 60_000;
const IDE_IDLE_POLL_MS = 1_000;

/** How the idle check sees time and the IDE store; tests replace each part. */
export interface IdeIdleProbe {
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readFileMtimes?: (sessionId: string, storeName: string) => Promise<number[]>;
  home?: string;
}

export type IdeIdleCheckResult = { ok: true } | { ok: false; error: string };

interface UnfinishedSentExchange {
  exchangeId: string;
  to?: string;
}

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

function findUnfinishedSentExchange(
  logPath: string,
  sessionId: string,
  now: number = Date.now(),
  maxAgeMs?: number,
): UnfinishedSentExchange | undefined {
  const events = readEvents(logPath);
  const states = latestStates(events);
  const byExchange = new Map<
    string,
    { firstType: string; sent: boolean; newestTs: number; to?: string }
  >();
  for (const event of events) {
    const entry = byExchange.get(event.exchangeId) ?? {
      firstType: event.type,
      sent: false,
      newestTs: event.ts,
      ...(event.to ? { to: event.to } : {}),
    };
    if (event.senderSessionId === sessionId) entry.sent = true;
    if (event.ts > entry.newestTs) entry.newestTs = event.ts;
    if (!entry.to && event.to) entry.to = event.to;
    byExchange.set(event.exchangeId, entry);
  }
  for (const [exchangeId, entry] of byExchange) {
    if (!entry.sent) continue;
    if (entry.firstType !== 'relay' && entry.firstType !== 'direct') continue;
    const state = states.get(exchangeId);
    if (state === undefined || isTerminal(state)) continue;
    if (maxAgeMs !== undefined && now - entry.newestTs >= maxAgeMs) continue;
    return { exchangeId, ...(entry.to ? { to: entry.to } : {}) };
  }
  return undefined;
}

function waitingExchangeError(
  sessionId: string,
  unfinished: UnfinishedSentExchange,
  scriptPath: string,
): string {
  const cmd = clientCommand(scriptPath);
  const recipient = unfinished.to ?? 'another agent';
  return (
    `Antigravity IDE session ${sessionId} is waiting for exchange ${unfinished.exchangeId} ` +
    `to ${recipient}; nothing was written. If this question was put to you, answer with ` +
    `${cmd} reply ${unfinished.exchangeId}; otherwise try again later or post on the board ` +
    `(${cmd} board post).`
  );
}

/** Check synchronously whether an Antigravity IDE chat is waiting on a recent
 *  unfinished exchange it sent. */
export function checkAntigravityIdeNotWaiting(options: {
  sessionId: string;
  logPath: string;
  scriptPath?: string;
  now?: number;
  maxAgeMs?: number;
}): IdeIdleCheckResult {
  const scriptPath = options.scriptPath ?? busPaths().script;
  const unfinished = findUnfinishedSentExchange(
    options.logPath,
    options.sessionId,
    options.now,
    options.maxAgeMs,
  );
  if (unfinished !== undefined) {
    return { ok: false, error: waitingExchangeError(options.sessionId, unfinished, scriptPath) };
  }
  return { ok: true };
}

/** Non-blocking single-shot check for callers that must not wait (board wakes). */
export async function checkAntigravityIdeIdleOnce(options: {
  sessionId: string;
  storeName: string;
  logPath: string;
  scriptPath?: string;
  maxAgeMs?: number;
  deps?: IdeIdleProbe;
}): Promise<IdeIdleCheckResult> {
  const { sessionId, storeName, logPath, scriptPath, maxAgeMs, deps } = options;
  const now = deps?.now ?? Date.now;
  const notWaiting = checkAntigravityIdeNotWaiting({
    sessionId,
    logPath,
    ...(scriptPath ? { scriptPath } : {}),
    now: now(),
    ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
  });
  if (!notWaiting.ok) return notWaiting;
  const readFileMtimes =
    deps?.readFileMtimes ??
    ((id: string, store: string) => defaultReadFileMtimes(id, store, deps?.home));
  const mtimes = await readFileMtimes(sessionId, storeName);
  if (mtimes.length === 0) return { ok: true };
  const newest = Math.max(...mtimes);
  if (now() - newest >= IDE_IDLE_QUIET_MS) return { ok: true };
  return {
    ok: false,
    error: `Antigravity IDE session ${sessionId} is mid-turn (conversation files updated within ${Math.round(IDE_IDLE_QUIET_MS / 1000)} s); busy, not woken.`,
  };
}

/** Verify an Antigravity IDE conversation is not waiting on an unfinished
 *  exchange it sent, and wait until its conversation files have been quiet
 *  for `IDE_IDLE_QUIET_MS` (up to `IDE_IDLE_WAIT_MAX_MS`). */
export async function waitForAntigravityIdeIdle(options: {
  sessionId: string;
  storeName: string;
  logPath: string;
  scriptPath?: string;
  maxAgeMs?: number;
  signal: AbortSignal;
  deps?: IdeIdleProbe;
}): Promise<IdeIdleCheckResult> {
  const { sessionId, storeName, logPath, scriptPath, maxAgeMs, signal, deps } = options;
  const now = deps?.now ?? Date.now;
  const notWaiting = checkAntigravityIdeNotWaiting({
    sessionId,
    logPath,
    ...(scriptPath ? { scriptPath } : {}),
    now: now(),
    ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
  });
  if (!notWaiting.ok) return notWaiting;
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
      const cmd = clientCommand(scriptPath ?? busPaths().script);
      return {
        ok: false,
        error:
          `Antigravity IDE session ${sessionId} stayed active for 10 minutes; nothing was written. ` +
          `Post to the agent board (${cmd} board post) instead.`,
      };
    }
    const remainingQuiet = IDE_IDLE_QUIET_MS - quietFor;
    const remainingDeadline = deadline - current;
    const waitMs = Math.max(0, Math.min(IDE_IDLE_POLL_MS, remainingQuiet, remainingDeadline));
    await sleep(waitMs, signal);
  }
}
