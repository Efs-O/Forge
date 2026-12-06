/** Replay-aware reader for Forge session-log JSONL rows. */
import * as fs from 'fs';
import { createHash } from 'crypto';
import { getLogger } from '../util/logger';
import { isJsonObject, parseJson } from '../util/jsonInput';

const log = getLogger();

/** Parses complete JSONL rows, skips torn lines, and collapses transcript replays; async readers pass text to the same parser. */
export function readSessionLogRows(file: string): Array<Record<string, unknown>> {
  return parseSessionLogRows(fs.readFileSync(file, 'utf8'), file);
}

/**
 * The longest replay run starting at `index`: a replay is two or more rows that
 * match a run already accepted, so a length below 2 means "this is new data".
 * Pre-cursor logs re-appended the full transcript on each reload, and only a
 * repeated contiguous run of it may be collapsed — equal individual rows are
 * valid data.
 */
function replayRunLength(
  index: number,
  hash: string,
  parsedHashes: string[],
  acceptedHashes: string[],
  acceptedStarts: Map<string, number[]>,
): number {
  let replayLength = 0;
  for (const start of acceptedStarts.get(hash) ?? []) {
    let length = 0;
    while (
      index + length < parsedHashes.length &&
      start + length < acceptedHashes.length &&
      parsedHashes[index + length] === acceptedHashes[start + length]
    ) {
      length += 1;
    }
    replayLength = Math.max(replayLength, length);
  }
  return replayLength;
}

/**
 * The same decode applied to text already in hand. `source` is where the text
 * came from and appears only in the warning about skipped lines.
 */
export function parseSessionLogRows(raw: string, source?: string): Array<Record<string, unknown>> {
  const parsedRows: Array<Record<string, unknown>> = [];
  let unreadable = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const json = parseJson(line);
    if (!json.ok) {
      // A crash mid-append leaves a torn last line; it must not hide the log.
      unreadable += 1;
      continue;
    }
    if (!isJsonObject(json.value)) continue;
    parsedRows.push(json.value);
  }
  if (unreadable > 0) {
    log.warn(`[sessionLogRows] ${source ?? 'log text'}: skipped ${unreadable} unreadable line(s)`);
  }
  const rows: Array<Record<string, unknown>> = [];
  const historyHashes: string[] = [];
  const acceptedHashes: string[] = [];
  const hashRow = (row: Record<string, unknown>): string => {
    const canonical = { ...row };
    delete canonical['timestamp_ms'];
    return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  };
  const parsedHashes = parsedRows.map(hashRow);
  // Accepted positions per hash, so a legacy replay scan only visits starts that match.
  const acceptedStarts = new Map<string, number[]>();
  const hasCursor = parsedRows.some((row) => row['type'] === 'cursor');
  let expectedReplay: string[] | undefined;
  let replayBuffer: Array<{ row: Record<string, unknown>; hash: string }> = [];
  const appendRow = (row: Record<string, unknown>, hash: string): void => {
    rows.push(row);
    const starts = acceptedStarts.get(hash);
    if (starts) starts.push(acceptedHashes.length);
    else acceptedStarts.set(hash, [acceptedHashes.length]);
    acceptedHashes.push(hash);
    if (['user', 'assistant', 'tool'].includes(String(row['role']))) historyHashes.push(hash);
  };
  const flushReplayBuffer = (): void => {
    for (const item of replayBuffer) appendRow(item.row, item.hash);
    replayBuffer = [];
    expectedReplay = undefined;
  };
  for (let index = 0; index < parsedRows.length; index += 1) {
    const row = parsedRows[index];
    if (row['type'] === 'cursor' && typeof row['written_count'] === 'number') {
      flushReplayBuffer();
      expectedReplay = hasCursor
        ? historyHashes.slice(0, Math.max(0, row['written_count']))
        : undefined;
      if (expectedReplay?.length === 0) expectedReplay = undefined;
      rows.push(row);
      continue;
    }
    const role = row['role'];
    const hash = parsedHashes[index];
    if (expectedReplay && ['user', 'assistant', 'tool'].includes(String(role))) {
      const offset = replayBuffer.length;
      if (hash === expectedReplay[offset]) {
        replayBuffer.push({ row, hash });
        if (replayBuffer.length === expectedReplay.length) {
          replayBuffer = [];
          expectedReplay = undefined;
        }
        continue;
      }
      // A matching single row is not enough to call it a replay. Once the
      // sequence diverges, preserve every buffered row as new transcript.
      flushReplayBuffer();
    }
    if (!hasCursor) {
      const replayLength = replayRunLength(
        index,
        hash,
        parsedHashes,
        acceptedHashes,
        acceptedStarts,
      );
      if (replayLength >= 2) {
        index += replayLength - 1;
        continue;
      }
    }
    appendRow(row, hash);
  }
  flushReplayBuffer();
  return rows;
}
