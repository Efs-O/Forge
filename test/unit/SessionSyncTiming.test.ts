import { describe, expect, it, vi } from 'vitest';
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

describe('timeSessionSync', () => {
  /** A clock that reads the given instants in order: start, then end. */
  const clockAt = (...instants: number[]) => {
    const queue = [...instants];
    return () => queue.shift() ?? 0;
  };

  it('does not serialize a quick sync that carries no rows', () => {
    const empty = msgWith({});
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      const warn = vi.fn();
      timeSessionSync({
        clock: clockAt(0, 3),
        build: () => empty,
        post: () => undefined,
        warn,
      });
      expect(stringify).not.toHaveBeenCalledWith(empty);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
  });

  it('still serializes a sync that carries rows, for its byte figure', () => {
    const withRows = msgWith({ abcdef123: rows(2) });
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      timeSessionSync({ clock: clockAt(0, 3), build: () => withRows, post: () => undefined });
      expect(stringify).toHaveBeenCalledWith(withRows);
    } finally {
      stringify.mockRestore();
    }
  });

  it('warns on a slow sync with no rows, without a byte figure', () => {
    const warn = vi.fn();
    timeSessionSync({
      clock: clockAt(0, SESSION_SYNC_WARN_MS + 1),
      build: () => msgWith({}),
      post: () => undefined,
      warn,
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('bytes, rows: none'));
  });
});
