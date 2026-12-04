import * as fs from 'fs';
import * as path from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../src/llm/types';

// SESSIONS_DIR is computed at module load from os.homedir(), so the stub has to
// be in place before SessionLogger is imported.
/* eslint-disable @typescript-eslint/no-require-imports -- vi.hoisted() runs before this file's imports are initialized, so only require() is available inside it. */
const { fakeHome } = vi.hoisted(() => {
  const nodeFs = require('fs') as typeof import('fs');
  const nodeOs = require('os') as typeof import('os');
  const nodePath = require('path') as typeof import('path');
  return { fakeHome: { dir: nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'forge-ste-')) } };
});
/* eslint-enable @typescript-eslint/no-require-imports */
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: actual, homedir: () => fakeHome.dir };
});

import { SessionLogger } from '../../src/sidebar/conversation/SessionLogger';

// The fake home is this file's own temp folder; nothing else removes it.
afterAll(() => fs.rmSync(fakeHome.dir, { recursive: true, force: true }));

describe('SessionLogger turn errors', () => {
  const home = fakeHome.dir;

  beforeEach(() => {
    fs.rmSync(path.join(home, '.forge'), { recursive: true, force: true });
  });

  afterEach(() => vi.restoreAllMocks());

  const readRows = (id: string): Record<string, unknown>[] =>
    fs
      .readFileSync(path.join(home, '.forge', 'sessions', `${id}.jsonl`), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  it('recovers legacy result names by exact call id across flushes, scoped to this transcript', () => {
    for (const [id, name] of [
      ['legacy-a', 'edit_file'],
      ['legacy-b', 'read_file'],
    ]) {
      const logger = new SessionLogger(id!, 'title', 'm1');
      const prefix: ChatMessage[] = [
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'same-id', type: 'function', function: { name: name!, arguments: '{}' } },
          ],
        },
      ];
      logger.flush(prefix, 'm1');
      logger.flush(
        [
          ...prefix,
          {
            role: 'tool',
            tool_call_id: 'same-id',
            content: 'Error: failure',
          },
        ],
        'm1',
      );
      expect(readRows(id!).find((row) => row.role === 'tool')).toMatchObject({
        tool_call_id: 'same-id',
        name,
      });
    }
  });

  it('does not guess a missing name from result text or another call id', () => {
    const logger = new SessionLogger('legacy-miss', 'title', 'm1');
    logger.flush(
      [
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'known', type: 'function', function: { name: 'read_file', arguments: '{}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'other', content: 'Error: edit_file failed' },
      ],
      'm1',
    );
    expect(readRows('legacy-miss').find((row) => row.role === 'tool')).not.toHaveProperty('name');
  });

  it('does not let a later reuse of a call id rename an earlier result', () => {
    const logger = new SessionLogger('reused-id', 'title', 'm1');
    const messages: ChatMessage[] = ['edit_file', 'read_file'].flatMap((name) => [
      {
        role: 'assistant' as const,
        content: null,
        tool_calls: [
          { id: 'reused', type: 'function' as const, function: { name, arguments: '{}' } },
        ],
      },
      { role: 'tool' as const, tool_call_id: 'reused', content: 'Error: failed' },
    ]);
    logger.flush(messages, 'm1');
    expect(
      readRows('reused-id')
        .filter((row) => row.role === 'tool')
        .map((row) => row.name),
    ).toEqual(['edit_file', 'read_file']);
  });

  it('records the initiating reason of an interrupted turn', () => {
    const logger = new SessionLogger('c-stop', 'title', 'm1');
    logger.logTurnStopped('cancelled', 'm1', 'config reload');
    expect(readRows('c-stop').at(-1)).toMatchObject({
      type: 'turn_stopped',
      kind: 'cancelled',
      stop_reason: 'config reload',
      model: 'm1',
    });
  });

  // The 2026-09-09 failure: a 543-row log ended on a successful tool row, so
  // the file read as a healthy turn and the only record of the error was the
  // rendered chat.
  it('records a failed turn beneath the rows it produced', () => {
    const logger = new SessionLogger('c-err', 'title', 'm1');
    const messages: ChatMessage[] = [{ role: 'user', content: 'do it' }];
    logger.flush(messages, 'm1');
    logger.logTurnError('fetch failed: read ECONNRESET', 'm1');

    const rows = readRows('c-err');
    const error = rows.filter((r) => r['type'] === 'turn_error');
    expect(error).toHaveLength(1);
    expect(error[0]?.['message']).toBe('fetch failed: read ECONNRESET');
    expect(error[0]?.['model']).toBe('m1');
    // Beneath, not before: the ordering is what ties the error to its turn.
    expect(rows.indexOf(error[0]!)).toBe(rows.length - 1);
  });

  it('writes the session header even when the turn failed before any message', () => {
    const logger = new SessionLogger('c-early', 'title', 'm1');
    logger.logTurnError('Backend failed to start: spawn ENOENT', 'm1');

    const rows = readRows('c-early');
    expect(rows[0]?.['type']).toBe('session_start');
    expect(rows.at(-1)?.['type']).toBe('turn_error');
  });

  it('records a stall as structured turn error data and keeps the readable message clean', () => {
    const logger = new SessionLogger('c-stall', 'title', 'm1');
    const stall = {
      last_delta_kind: 'tool_args',
      last_delta_ms: 12_345,
      idle_ms: 120_000,
      probe: 'alive',
    };
    logger.logTurnError(
      `Stream stalled after 120s idle [forge_stall=${JSON.stringify(stall)}]`,
      'm1',
    );
    const row = readRows('c-stall').at(-1);
    expect(row?.['message']).toBe('Stream stalled after 120s idle');
    expect(row?.['stall']).toEqual(stall);
  });

  it('marks a delivered mid-turn user row', () => {
    const logger = new SessionLogger('c-mid-turn', 'title', 'm1');
    logger.flush([{ role: 'user', content: 'follow up', midTurn: true }], 'm1');

    expect(readRows('c-mid-turn').find((row) => row['role'] === 'user')).toMatchObject({
      content: 'follow up',
      delivered: 'mid_turn',
    });
  });

  it('records turn outcome, provider rounds, and finish reason', () => {
    const logger = new SessionLogger('c-end', 'title', 'm1');
    logger.logTurnEnd('completed', 3, 'stop', 'm1');

    expect(readRows('c-end').at(-1)).toMatchObject({
      type: 'turn_end',
      outcome: 'completed',
      rounds: 3,
      finish_reason: 'stop',
      model: 'm1',
    });
  });
});
