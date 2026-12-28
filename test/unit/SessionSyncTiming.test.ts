import { describe, expect, it } from 'vitest';
import {
  sessionSyncWarnLine,
  timeSessionSync,
  SESSION_SYNC_WARN_BYTES,
  SESSION_SYNC_WARN_MS,
} from '../../src/sidebar/sessionSyncTiming';
import type { SessionSyncMsg } from '../../src/sidebar/messageBridge';

const msgWith = (messagesById: SessionSyncMsg['messagesById']): SessionSyncMsg =>
  ({
    type: 'sessionSync',
    activeId: 'abcdef123',
    tabs: [],
    history: [],
    archived: [],
    waitingIds: [],
    rowWindowById: {},
    messagesById,
  }) as SessionSyncMsg;

const rows = (n: number) =>
  Array.from({ length: n }, () => ({ role: 'user' as const, content: 'x' }));

describe('sessionSyncWarnLine', () => {
  const thresholds = { ms: 50, bytes: 1000 };

  it('logs nothing at or under both thresholds', () => {
    const msg = msgWith({ abcdef123: rows(2) });
    expect(sessionSyncWarnLine(50, 1000, msg, thresholds)).toBeUndefined();
    expect(sessionSyncWarnLine(0, 0, msg, thresholds)).toBeUndefined();
  });

  it('logs one line with ms, bytes and per-id row counts past the time threshold', () => {
    const line = sessionSyncWarnLine(50.5, 10, msgWith({ abcdef123: rows(3) }), thresholds);
    expect(line).toBe('[sessionSync] 50.5 ms, 10 bytes, rows: abcdef=3');
  });

  it('logs past the byte threshold even when fast', () => {
    const line = sessionSyncWarnLine(1, 1001, msgWith({}), thresholds);
    expect(line).toBe('[sessionSync] 1.0 ms, 1001 bytes, rows: none');
  });

  it('uses the shipped 50 ms and 1 MB thresholds by default', () => {
    expect(SESSION_SYNC_WARN_MS).toBe(50);
    expect(SESSION_SYNC_WARN_BYTES).toBe(1_000_000);
  });
});

describe('timeSessionSync', () => {
  it('posts the built message and warns only when the injected clock passes the threshold', () => {
    const warnings: string[] = [];
    let now = 0;
    const posted: SessionSyncMsg[] = [];
    const message = msgWith({ abcdef123: rows(1) });
    const result = timeSessionSync({
      clock: () => now,
      build: () => {
        now += 60;
        return message;
      },
      post: (msg) => posted.push(msg),
      thresholds: { ms: 50, bytes: 1_000_000 },
      warn: (line) => warnings.push(line),
    });

    expect(result).toBe(message);
    expect(posted).toEqual([message]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^\[sessionSync\] 60\.0 ms, \d+ bytes, rows: abcdef=1$/);
  });

  it('stays silent for a fast, small sync', () => {
    const warnings: string[] = [];
    timeSessionSync({
      clock: () => 0,
      build: () => msgWith({}),
      post: () => undefined,
      warn: (line) => warnings.push(line),
    });
    expect(warnings).toEqual([]);
  });
});
