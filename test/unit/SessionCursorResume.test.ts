/**
 * F1 regression (plan CONFIRMED_AUDIT_FIXES_PLAN, Phase 2): durable resume when
 * the cursor row is lost or its append was contended. Moved from the audit
 * probe `.forge/tmp/audit-confirm/cursorProbe.test.ts` and extended with the
 * plan's criterion-3 flip (cursor past the 1 MB window), the criterion-4 pair
 * (one failed then retried cursor append; every attempt failing logs at error)
 * and criterion 5 (no duplicate role rows when all cursor rows are stripped).
 */
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../src/llm/types';

// SESSIONS_DIR is computed at module load from os.homedir(), so the stub has to
// be in place before SessionLogger is imported.
/* eslint-disable @typescript-eslint/no-require-imports -- vi.hoisted() runs before this file's imports are initialized, so only require() is available inside it. */
const { fakeHome, appendState, logged } = vi.hoisted(() => {
  const nodeFs = require('fs') as typeof import('fs');
  const nodeOs = require('os') as typeof import('os');
  const nodePath = require('path') as typeof import('path');
  return {
    fakeHome: { dir: nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'forge-cursor-')) },
    appendState: { mode: 'off' as 'off' | 'once' | 'always', cursorAttempts: 0 },
    logged: { warn: [] as string[], error: [] as string[] },
  };
});
/* eslint-enable @typescript-eslint/no-require-imports */

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: actual, homedir: () => fakeHome.dir };
});

// Only the session-log cursor append is intercepted, and only while armed:
// message rows, headers and every other fs call pass through untouched.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const contended = (): Error => {
    const err = new Error('EPERM: operation not permitted, append');
    (err as NodeJS.ErrnoException).code = 'EPERM';
    return err;
  };
  return {
    ...actual,
    default: actual,
    appendFileSync: (
      target: fs.PathLike,
      data: Parameters<typeof fs.appendFileSync>[1],
      options?: Parameters<typeof fs.appendFileSync>[2],
    ) => {
      const isCursorRow = typeof data === 'string' && data.includes('"type":"cursor"');
      if (isCursorRow && appendState.mode !== 'off') {
        appendState.cursorAttempts += 1;
        if (appendState.mode === 'always' || appendState.cursorAttempts === 1) {
          throw contended();
        }
      }
      return actual.appendFileSync(target, data, options);
    },
  };
});

// The give-up error probes the Restart Manager through PowerShell; the retry
// behaviour under test does not need it, and the probe would add seconds.
vi.mock('../../src/util/windowsFileHolders', () => ({
  windowsFileHolders: () => undefined,
  windowsFileHoldersAsync: async () => undefined,
}));

vi.mock('../../src/util/logger', () => {
  const record = (sink: string[]) => (msg: string) => {
    sink.push(msg);
  };
  const logger = {
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: record(logged.warn),
    error: record(logged.error),
    show: () => {},
    dispose: () => {},
    setLevel: () => {},
  };
  return { getLogger: () => logger, logger, initLogger: () => {} };
});

import { readResumeCursor } from '../../src/sessions/sessionCursor';
import { SessionLogger } from '../../src/sidebar/conversation/SessionLogger';

// The fake home is this file's own temp folder; nothing else removes it.
afterAll(() => fs.rmSync(fakeHome.dir, { recursive: true, force: true }));

const sessionId = 'cursor-resume-test';
const sessionFile = (): string =>
  path.join(fakeHome.dir, '.forge', 'sessions', `${sessionId}.jsonl`);
const rows = (): Array<Record<string, unknown>> =>
  fs
    .readFileSync(sessionFile(), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
const cursorRows = () => rows().filter((r) => r['type'] === 'cursor');
const roleRows = () => rows().filter((r) => r['role'] !== undefined);

const fourMessages = (): ChatMessage[] => [
  { role: 'user', content: 'u1' } as ChatMessage,
  { role: 'assistant', content: 'a1' } as ChatMessage,
  { role: 'user', content: 'u2' } as ChatMessage,
  { role: 'assistant', content: 'a2' } as ChatMessage,
];

describe('readResumeCursor recovery', () => {
  beforeEach(() => {
    fs.rmSync(path.join(fakeHome.dir, '.forge'), { recursive: true, force: true });
    appendState.mode = 'off';
    appendState.cursorAttempts = 0;
  });

  it('returns the written_count when the cursor row is near EOF', () => {
    const file = path.join(fakeHome.dir, 'near.log');
    fs.writeFileSync(
      file,
      '{"role":"user"}\n{"type":"cursor","written_count":7}\n{"role":"assistant"}\n',
    );
    expect(readResumeCursor(file)).toBe(7);
  });

  it('finds the cursor row past the 1 MB window with the full-file fallback (F1)', () => {
    // Before the fallback this returned 0 and the next flush replayed
    // everything already on disk.
    const file = path.join(fakeHome.dir, 'far.log');
    const bigLine = '{"role":"tool","content":"' + 'x'.repeat(400_000) + '"}';
    fs.writeFileSync(
      file,
      '{"role":"user"}\n{"type":"cursor","written_count":7}\n' +
        `${bigLine}\n${bigLine}\n${bigLine}\n`,
    );
    // The cursor row sits ~1.2 MB from EOF: outside the scan window.
    expect(readResumeCursor(file)).toBe(7);
  });

  it('counts only parsed message rows, not rows that merely mention role', () => {
    // Pins countWrittenMessageRows' parser-level filtering: the `"role"`
    // substring is only a fast pre-filter; the parsed `role` field decides.
    const file = path.join(fakeHome.dir, 'rolefilter.log');
    fs.writeFileSync(
      file,
      [
        '{"role":"user","content":"u1"}',
        '{"role":"assistant","content":"a1"}',
        // Carries the `"role"` substring via its note, but its role field is
        // named changed_role — a request_prefix row, not a message row.
        '{"type":"request_prefix","first_changed":0,"changed_role":"user","note":"role"}',
        // The value itself is the word role; still no top-level role field.
        '{"type":"note","body":"role"}',
        // Torn line: unparseable, skipped.
        '{"role":"user","content":"torn',
      ].join('\n') + '\n',
    );
    expect(readResumeCursor(file)).toBe(2);
  });
});

describe('SessionLogger durable resume when the cursor row is lost', () => {
  beforeEach(() => {
    fs.rmSync(path.join(fakeHome.dir, '.forge'), { recursive: true, force: true });
    appendState.mode = 'off';
    appendState.cursorAttempts = 0;
    logged.warn.length = 0;
    logged.error.length = 0;
  });

  it('replays nothing when all cursor rows are stripped (criterion 5)', () => {
    const messages = fourMessages();
    new SessionLogger(sessionId, 'T', 'm').flush(messages, 'm');
    expect(cursorRows()).toHaveLength(1);

    // Simulate the lost cursor append: strip the cursor row(s), keep everything else.
    const withoutCursor = fs
      .readFileSync(sessionFile(), 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '' && !line.includes('"type":"cursor"'));
    fs.writeFileSync(sessionFile(), withoutCursor.join('\n') + '\n');

    // A reload seeds writtenCount from the message-row count (4), so the next
    // flush of the same messages appends zero duplicate role rows. Before F1
    // this seeded 0 and replayed all four (8 role rows, u1 twice).
    new SessionLogger(sessionId, 'T', 'm').flush(messages, 'm');
    expect(roleRows()).toHaveLength(4);
    expect(roleRows().filter((r) => r['content'] === 'u1')).toHaveLength(1);
  });

  it('retries a contended cursor append once and lands exactly one cursor row (criterion 4a)', () => {
    appendState.mode = 'once';
    const messages = fourMessages();
    new SessionLogger(sessionId, 'T', 'm').flush(messages, 'm');
    // The first attempt threw EPERM; the retry landed it.
    expect(appendState.cursorAttempts).toBe(2);
    expect(cursorRows()).toHaveLength(1);
    expect(cursorRows()[0]?.['written_count']).toBe(4);
    expect(logged.error).toHaveLength(0);

    // Reload-style re-flush of the same messages: no duplicates.
    new SessionLogger(sessionId, 'T', 'm').flush(messages, 'm');
    expect(roleRows()).toHaveLength(4);
    expect(cursorRows()).toHaveLength(1);
  });

  it('logs the final cursor-append failure at error level (criterion 4b)', () => {
    appendState.mode = 'always';
    new SessionLogger(sessionId, 'T', 'm').flush(fourMessages(), 'm');
    // The message rows still landed; only the cursor row was lost.
    expect(roleRows()).toHaveLength(4);
    expect(cursorRows()).toHaveLength(0);
    expect(logged.error.some((line) => line.includes('cursor append failed'))).toBe(true);
    // The plain append path warns; the cursor path must not warn instead.
    expect(logged.warn.filter((line) => line.includes('cursor append failed'))).toHaveLength(0);
    // The loss is recoverable: a reload seeds from the message-row count and
    // replays nothing.
    new SessionLogger(sessionId, 'T', 'm').flush(fourMessages(), 'm');
    expect(roleRows()).toHaveLength(4);
  }, 30_000);
});
