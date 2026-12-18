import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'node:child_process';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentBoardStore, agentBoardKey } from '../../src/agentMesh/board/agentBoardStore';
import { canonicalPath } from '../../src/tools/gitDiscovery';

const roots: string[] = [];
function temp(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-board-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const poster = (id: string, name: string) => ({ kind: 'cli_agent' as const, id, name });

describe('AgentBoardStore', () => {
  it("stores a thread and reads every author's post and timestamp", async () => {
    const root = temp();
    const store = new AgentBoardStore({ root, board: 'repo' });
    const start = await store.append({
      threadId: 't1',
      from: poster('codex:1', 'codex'),
      kind: 'start',
      title: 'Topic',
      body: 'first',
      ts: 10,
    });
    const reply = await store.append({
      threadId: 't1',
      from: poster('claude:2', 'claude'),
      kind: 'post',
      body: 'second',
      ts: 20,
    });
    expect(store.readThread('t1')?.events).toEqual([start, reply]);
  });

  it('repairs a torn final row before appending', async () => {
    const root = temp();
    const store = new AgentBoardStore({ root, board: 'repo' });
    const first = await store.append({
      threadId: 't1',
      from: poster('c:1', 'codex'),
      kind: 'start',
      title: 'T',
      body: 'one',
    });
    fs.appendFileSync(store.logPath, '{torn');
    const second = await store.append({
      threadId: 't1',
      from: poster('d:2', 'claude'),
      kind: 'post',
      body: 'two',
    });
    expect(store.readEvents().map((event) => event.seq)).toEqual([first.seq, second.seq]);
    expect(fs.readFileSync(store.logPath, 'utf8').trim().split('\n')).toHaveLength(3);
  });

  it('serializes concurrent appends and does not reparse an unchanged file', async () => {
    const root = temp();
    const store = new AgentBoardStore({ root, board: 'repo' });
    await Promise.all(
      ['a', 'b'].map((id) =>
        store.append({ threadId: 't', from: poster(id, id), kind: 'post', body: id }),
      ),
    );
    const first = store.readEvents();
    const reader = await import('../../src/util/ndjsonTolerantRead');
    const spy = vi.spyOn(reader, 'readTolerantNdjson');
    store.readEvents();
    store.readEvents();
    expect(store.readEvents().map((event) => event.seq)).toEqual([1, 2]);
    expect(new Set(first.map((event) => event.seq)).size).toBe(2);
    expect(spy).not.toHaveBeenCalled();
  });

  it('drops a cached board when the log disappears', async () => {
    const root = temp();
    const store = new AgentBoardStore({ root, board: 'repo' });
    const event = await store.append({
      threadId: 't',
      from: poster('c:1', 'codex'),
      kind: 'start',
      title: 'T',
      body: 'x',
    });
    const original = fs.readFileSync(store.logPath);
    const stat = fs.statSync(store.logPath);
    expect(store.readEvents()).toEqual([event]);
    fs.unlinkSync(store.logPath);
    expect(store.readEvents()).toEqual([]);
    fs.writeFileSync(store.logPath, original);
    fs.utimesSync(store.logPath, stat.atime, stat.mtime);
    expect(store.readEvents()).toEqual([event]);
  });

  it('serializes 100 appends from two real Node processes', async () => {
    const root = temp();
    const runner = path.resolve('node_modules/vitest/vitest.mjs');
    const child = (): Promise<void> =>
      new Promise((resolve, reject) => {
        const proc = spawn(
          process.execPath,
          [
            runner,
            'run',
            '--pool=forks',
            '--maxWorkers=1',
            'test/unit/AgentBoardAppendWorker.test.ts',
          ],
          {
            cwd: process.cwd(),
            env: { ...process.env, AGENT_BOARD_WORKER: '1', AGENT_BOARD_ROOT: root },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let output = '';
        proc.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
        proc.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()));
        proc.once('error', reject);
        proc.once('exit', (code) =>
          code === 0 ? resolve() : reject(new Error(`board worker exited ${code}: ${output}`)),
        );
      });
    await Promise.all([child(), child()]);
    const events = new AgentBoardStore({ root, board: 'repo' }).readEvents();
    expect(events).toHaveLength(100);
    expect(new Set(events.map((event) => event.seq)).size).toBe(100);
    expect(
      fs.readFileSync(path.join(root, 'board.ndjson'), 'utf8').trim().split('\n'),
    ).toHaveLength(100);
  }, 30_000);

  it('keys a git repository by its common dir and a non-git folder canonically', async () => {
    const root = temp();
    execFileSync('git', ['init', '-b', 'main', root], { stdio: 'ignore' });
    fs.writeFileSync(path.join(root, 'README.md'), 'board');
    execFileSync('git', ['-C', root, 'add', 'README.md'], { stdio: 'ignore' });
    execFileSync(
      'git',
      [
        '-C',
        root,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '-m',
        'init',
      ],
      { stdio: 'ignore' },
    );
    const worktree = path.join(root, 'worktree');
    execFileSync('git', ['-C', root, 'worktree', 'add', '--detach', worktree], { stdio: 'ignore' });
    expect(await agentBoardKey(worktree)).toBe(await agentBoardKey(root));
    const plain = temp();
    expect(await agentBoardKey(plain)).toBe(canonicalPath(plain));
  });

  it('refuses after five seconds while another live pid holds board.lock', async () => {
    const root = temp();
    const store = new AgentBoardStore({ root, board: 'repo', isHostAlive: () => true });
    fs.writeFileSync(
      store.lockPath,
      JSON.stringify({ host_pid: process.pid + 100, host_started_at: Date.now() }),
    );
    await expect(
      store.append({ threadId: 't', from: poster('c:1', 'codex'), kind: 'post', body: 'x' }),
    ).rejects.toThrow('board is busy; try again');
  }, 7_000);

  it('only translates the lock deadline error and preserves unrelated lock failures', async () => {
    const root = temp();
    const store = new AgentBoardStore({
      root,
      board: 'repo',
      isHostAlive: () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      },
    });
    fs.writeFileSync(
      store.lockPath,
      JSON.stringify({ host_pid: process.pid + 100, host_started_at: Date.now() }),
    );
    await expect(
      store.append({ threadId: 't', from: poster('c:1', 'codex'), kind: 'post', body: 'x' }),
    ).rejects.toMatchObject({ message: 'permission denied', code: 'EACCES' });
  });

  it('persists and reads system-authored board events', async () => {
    const root = temp();
    const store = new AgentBoardStore({ root, board: 'repo' });
    await store.append({
      threadId: 't',
      from: { kind: 'system', id: 'board', name: 'board' },
      kind: 'post',
      to: 'claude:c-1',
      body: 'notice',
    });
    const events = new AgentBoardStore({ root, board: 'repo' }).readEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.from).toEqual({ kind: 'system', id: 'board', name: 'board' });
    expect(events[0]?.to).toBe('claude:c-1');
  });
});
