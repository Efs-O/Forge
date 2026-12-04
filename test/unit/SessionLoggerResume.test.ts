import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../src/llm/types';

// SESSIONS_DIR is computed at module load from os.homedir(), so the stub has to
// be in place before SessionLogger is imported.
/* eslint-disable @typescript-eslint/no-require-imports -- vi.hoisted() runs before this file's imports are initialized, so only require() is available inside it. */
const { fakeHome } = vi.hoisted(() => {
  const nodeFs = require('fs') as typeof import('fs');
  const nodeOs = require('os') as typeof import('os');
  const nodePath = require('path') as typeof import('path');
  return { fakeHome: { dir: nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'forge-slr-')) } };
});
/* eslint-enable @typescript-eslint/no-require-imports */
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: actual, homedir: () => fakeHome.dir };
});

import { SessionLogger } from '../../src/sidebar/conversation/SessionLogger';

// The fake home is this file's own temp folder; nothing else removes it.
afterAll(() => fs.rmSync(fakeHome.dir, { recursive: true, force: true }));

describe('SessionLogger resumes where the last run stopped', () => {
  const home = fakeHome.dir;
  const id = 'conv-resume';

  beforeEach(() => {
    fs.rmSync(path.join(home, '.forge'), { recursive: true, force: true });
  });

  const rows = (): Record<string, unknown>[] =>
    fs
      .readFileSync(path.join(home, '.forge', 'sessions', `${id}.jsonl`), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);

  const messageRows = () => rows().filter((r) => r['role'] !== undefined);

  const conversation = (turns: number): ChatMessage[] =>
    Array.from({ length: turns }, (_, i) => [
      { role: 'user', content: `ask ${i}` } as ChatMessage,
      { role: 'assistant', content: `answer ${i}` } as ChatMessage,
    ]).flat();

  it('does not re-write history when a reload builds a second logger', () => {
    const messages = conversation(3);
    new SessionLogger(id, 'T', 'm').flush(messages, 'm');
    expect(messageRows()).toHaveLength(6);

    // The reload: same conversation id, so the same file, but a fresh object.
    const next = conversation(4);
    new SessionLogger(id, 'T', 'm').flush(next, 'm');

    const logged = messageRows();
    expect(logged).toHaveLength(8);
    expect(logged.map((r) => r['content'])).toEqual(next.map((m) => m.content));
  });

  it('survives repeated reloads without compounding', () => {
    for (let run = 1; run <= 5; run++) {
      new SessionLogger(id, 'T', 'm').flush(conversation(run), 'm');
    }
    expect(messageRows()).toHaveLength(10);
  });

  it('writes one cursor row per flush that logged something', () => {
    const logger = new SessionLogger(id, 'T', 'm');
    logger.flush(conversation(1), 'm');
    logger.flush(conversation(1), 'm'); // nothing new
    logger.flush(conversation(2), 'm');

    const cursors = rows().filter((r) => r['type'] === 'cursor');
    expect(cursors.map((c) => c['written_count'])).toEqual([2, 4]);
  });

  it('resumes from the last whole cursor row when a kill tore the newest one', () => {
    const messages = conversation(3);
    new SessionLogger(id, 'T', 'm').flush(messages, 'm');
    const file = path.join(home, '.forge', 'sessions', `${id}.jsonl`);
    // A flush killed mid-write leaves a partial line behind. The cursor row is
    // written last, so it is the usual victim, and a tear past its 17th byte
    // still carries the text `"cursor"` the reader looks for.
    fs.appendFileSync(file, '{"type":"cursor","written_cou');

    const next = conversation(4);
    new SessionLogger(id, 'T', 'm').flush(next, 'm');

    const logged = fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return undefined;
        }
      })
      .filter(
        (row): row is Record<string, unknown> => row !== undefined && row['role'] !== undefined,
      );
    expect(logged).toHaveLength(8);
    expect(logged.map((r) => r['content'])).toEqual(next.map((m) => m.content));
  });

  it('re-writes from the start when the file was removed between runs', () => {
    new SessionLogger(id, 'T', 'm').flush(conversation(2), 'm');
    fs.rmSync(path.join(home, '.forge', 'sessions', `${id}.jsonl`));

    new SessionLogger(id, 'T', 'm').flush(conversation(2), 'm');
    expect(messageRows()).toHaveLength(4);
  });

  it('still records a session_start per run, so forge_version is per build', () => {
    new SessionLogger(id, 'T', 'm', { forgeVersion: '0.13.19' }).flush(conversation(1), 'm');
    new SessionLogger(id, 'T', 'm', { forgeVersion: '0.13.20' }).flush(conversation(2), 'm');

    const starts = rows().filter((r) => r['type'] === 'session_start');
    expect(starts.map((s) => s['forge_version'])).toEqual(['0.13.19', '0.13.20']);
  });

  it('writes matching tool call and result ids to session rows', () => {
    const messages: ChatMessage[] = [
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call-real',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"a"}' },
          },
        ],
      },
      { role: 'tool', content: 'file contents', tool_call_id: 'call-real', name: 'read_file' },
    ];
    new SessionLogger(id, 'T', 'm').flush(messages, 'm');
    const rows = messageRows();
    expect((rows[0]?.['tool_calls'] as Array<Record<string, unknown>>)[0]?.['id']).toBe(
      'call-real',
    );
    expect(rows[1]?.['tool_call_id']).toBe('call-real');
  });
});
