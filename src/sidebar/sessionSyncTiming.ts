/**
 * Local timing of every `sessionSync`: how long building and posting it took and
 * how many bytes it serialized to. A sync past 50 ms or 1 MB writes one warn line
 * to the local log. Nothing leaves the machine (no telemetry).
 *
 * Owner of the sync-timing thresholds and the warn-line format; `SidebarProvider`
 * calls `timeSessionSync` and does not repeat either.
 */

import { getLogger } from '../util/logger';
import type { SessionSyncMsg } from './messageBridge';

export const SESSION_SYNC_WARN_MS = 50;
export const SESSION_SYNC_WARN_BYTES = 1_000_000;

export interface SessionSyncThresholds {
  ms: number;
  bytes: number;
}

const DEFAULT_THRESHOLDS: SessionSyncThresholds = {
  ms: SESSION_SYNC_WARN_MS,
  bytes: SESSION_SYNC_WARN_BYTES,
};

/** The warn line for one sync, or `undefined` when both figures are within the thresholds. */
export function sessionSyncWarnLine(
  ms: number,
  bytes: number,
  msg: Pick<SessionSyncMsg, 'messagesById'>,
  thresholds: SessionSyncThresholds = DEFAULT_THRESHOLDS,
): string | undefined {
  if (ms <= thresholds.ms && bytes <= thresholds.bytes) return undefined;
  const rows = Object.entries(msg.messagesById)
    .map(([id, held]) => `${id.slice(0, 6)}=${held.length}`)
    .join(', ');
  return `[sessionSync] ${ms.toFixed(1)} ms, ${bytes} bytes, rows: ${rows || 'none'}`;
}

export interface TimeSessionSyncOptions {
  /** Monotonic milliseconds; injected so a test can drive the clock. */
  clock: () => number;
  build: () => SessionSyncMsg;
  post: (msg: SessionSyncMsg) => void;
  thresholds?: SessionSyncThresholds;
  warn?: (line: string) => void;
}

/** Build, then post, the sync, and log one warn line when it was slow or large. Returns the message. */
export function timeSessionSync(options: TimeSessionSyncOptions): SessionSyncMsg {
  const { clock, build, post, thresholds, warn = (line) => getLogger().warn(line) } = options;
  const started = clock();
  const msg = build();
  post(msg);
  const ms = clock() - started;
  // Serializing is the costly part of this check. A quick sync that carries no rows
  // skips it: the byte figure only matters when rows make the message large.
  const limits = thresholds ?? DEFAULT_THRESHOLDS;
  const skipBytes = ms <= limits.ms && Object.keys(msg.messagesById).length === 0;
  const bytes = skipBytes ? 0 : JSON.stringify(msg).length;
  const line = sessionSyncWarnLine(ms, bytes, msg, limits);
  if (line) warn(line);
  return msg;
}
