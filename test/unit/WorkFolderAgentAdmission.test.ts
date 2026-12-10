import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentRoutes } from '../../src/backend/agentRoutes';
import { busPaths } from '../../src/agentMesh/bus/agentBus';
import { PendingAgentReplies } from '../../src/agentMesh/links/pendingAgentReplies';
import { listenLoopback } from '../support/listenLoopback';

const execFileAsync = promisify(execFile);
const token = 'w'.repeat(64);
const senderId = '12345678-1234-4234-8234-123456789abc';
let temp: string;
let repo: string;
let worktree: string;
let server: http.Server;
let base: string;
let routes: AgentRoutes;
const routedFolder = vi.fn();
const busFolder = vi.fn();
const accepted: Array<Record<string, unknown> | undefined> = [];

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync('git', args, { cwd, shell: false, windowsHide: true });
}

function makeRoutes(): AgentRoutes {
  return new AgentRoutes({
    paths: () => busPaths(temp),
    token,
    workspaceRoot: repo,
    windowWorkspaceRoot: () => repo,
    inbox: {
      accept: (_prompt, _from, _front, options) => {
        accepted.push(options as Record<string, unknown> | undefined);
        return { position: accepted.length, id: `m${accepted.length}` };
      },
      cancel: () => 0,
      release: () => true,
      isQueued: () => false,
    },
    resolveInboundAgent: async (sender, selection) => {
      routedFolder(selection.workFolder);
      return {
        conversationId: 'linked-chat',
        title: 'Linked',
        sender: { kind: sender.kind, sessionId: sender.sessionId, title: 'Codex session' },
        link: {
          ...sender,
          cwd: repo,
          title: 'Codex session',
          linkedAt: 1,
          lastUsedAt: 1,
          origin: 'first-inbound',
        },
      };
    },
    pendingReplies: {
      create: () => ({ exchangeId: 'reply-id' }),
    } as unknown as PendingAgentReplies,
    openBusChat: async (options) => {
      busFolder(options.workFolder);
      return { ok: true, id: 'bus-chat', title: 'Bus chat' };
    },
  });
}

async function post(
  query: URLSearchParams,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}/agent/message?${query}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
    body: 'work in this folder',
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

beforeAll(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-work-folder-admission-'));
  repo = path.join(temp, 'repo');
  worktree = path.join(temp, 'worktree');
  await fs.mkdir(repo);
  await git(repo, 'init');
  await git(repo, 'config', 'user.email', 'work-folder-test@example.invalid');
  await git(repo, 'config', 'user.name', 'Work Folder Test');
  await fs.writeFile(path.join(repo, 'README.md'), 'test\n');
  await git(repo, 'add', 'README.md');
  await git(repo, 'commit', '-m', 'initial');
  await git(repo, 'worktree', 'add', '--detach', worktree);
  server = http.createServer((request, response) => void routes.handle(request, response));
  base = `http://127.0.0.1:${await listenLoopback(server)}`;
});

afterAll(async () => {
  routes.dispose();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await fs.rm(temp, { recursive: true, force: true });
});

describe('work folder HTTP admission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    accepted.length = 0;
  });
  beforeAll(() => {
    routes = makeRoutes();
    routes.setEnabled(true);
    routes.onListening(base);
  });

  it('passes a validated folder through linked sender and sender-less chat creation', async () => {
    const storedWorktree = await fs.realpath(worktree);
    const linked = await post(
      new URLSearchParams({
        from: 'codex',
        sender: JSON.stringify({ kind: 'codex', sessionId: senderId }),
        new_chat: 'true',
        folder: worktree,
      }),
    );
    expect(linked.status).toBe(202);
    expect(routedFolder).toHaveBeenLastCalledWith(storedWorktree);

    const senderless = await post(
      new URLSearchParams({
        from: 'automation',
        new_chat: 'true',
        folder: '../worktree',
      }),
    );
    expect(senderless.status).toBe(202);
    expect(busFolder).toHaveBeenLastCalledWith(storedWorktree);
    expect(accepted.map((options) => options?.workFolder)).toEqual([
      storedWorktree,
      storedWorktree,
    ]);
  });

  it('returns the validator text before either branch creates a chat', async () => {
    const missing = path.join(temp, 'missing');
    const response = await post(
      new URLSearchParams({
        from: 'automation',
        new_chat: 'true',
        folder: missing,
      }),
    );
    expect(response.status).toBe(400);
    expect(response.body.error).toBe(`Work folder ${missing} does not exist.`);
    const linked = await post(
      new URLSearchParams({
        from: 'codex',
        sender: JSON.stringify({ kind: 'codex', sessionId: senderId }),
        new_chat: 'true',
        folder: missing,
      }),
    );
    expect(linked.status).toBe(400);
    expect(linked.body.error).toBe(`Work folder ${missing} does not exist.`);
    expect(busFolder).not.toHaveBeenCalled();
    expect(routedFolder).not.toHaveBeenCalled();
  });
});
