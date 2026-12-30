import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import type { FakeCliChildBehaviour } from '../support/fakeCli';
import { CliAgentSession } from '../../src/cliAgents/CliAgentSession';
import { summarizeCliProgress } from '../../src/sidebar/turn/AgentProgress';
import type { CliAgentEvent, CliAgentRunResult } from '../../src/cliAgents/types';

const agyFixture = path.resolve(__dirname, '../fixtures/fake-agy-cli.mjs');
const RESUMED_ID = '11111111-2222-4333-8444-555555555555';
const FRESH_ID = 'da1090e6-af71-470e-85c3-b2952cf85d0f';

/** Every child this file's sessions spawned, so a test can wait for one to
 *  really exit before asserting its exit wrote no channel line. */
const fake = vi.hoisted(() => ({
  children: [] as ChildProcess[],
  /** Set: the spawn is faked, for the outcomes a fixture process cannot give on
   *  demand (a program that is not there). */
  behaviour: undefined as FakeCliChildBehaviour | undefined,
  terminations: 0,
}));

/** The Forge channel, captured instead of created: `src/util/logger` builds a
 *  VS Code output channel the moment it is imported. */
const logged = vi.hoisted(() => ({
  warn: [] as string[],
  info: [] as string[],
  error: [] as string[],
}));

vi.mock('../../src/cliAgents/cliProcess', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/cliAgents/cliProcess')>();
  const { fakeCliChild } = await import('../support/fakeCli');
  return {
    ...real,
    spawnCliProcess: async (options: Parameters<typeof real.spawnCliProcess>[0]) => {
      const child = fake.behaviour
        ? fakeCliChild(options.executable, fake.behaviour).child
        : await real.spawnCliProcess(options);
      fake.children.push(child);
      return child;
    },
    terminateProcessTree: async (...args: Parameters<typeof real.terminateProcessTree>) => {
      const [child] = args;
      if (fake.behaviour) {
        // A faked child has no process to taskkill; record the kill and return.
        fake.terminations++;
        child.kill();
        return;
      }
      await real.terminateProcessTree(...args);
    },
  };
});

vi.mock('../../src/util/logger', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/util/logger')>();
  return {
    ...real,
    getLogger: () => ({
      info: (message: string) => logged.info.push(message),
      warn: (message: string) => logged.warn.push(message),
      error: (message: string) => logged.error.push(message),
    }),
  };
});

function createSession(options: {
  confirmedSessionId?: string;
  executable?: string;
  argsPrefix?: string[];
}): CliAgentSession {
  fake.children.length = 0;
  fake.behaviour = undefined;
  fake.terminations = 0;
  logged.warn.length = 0;
  logged.info.length = 0;
  logged.error.length = 0;
  return new CliAgentSession({
    cliName: 'antigravity',
    executable: options.executable ?? process.execPath,
    argsPrefix: options.argsPrefix ?? [agyFixture],
    cwd: process.cwd(),
    ...(options.confirmedSessionId ? { confirmedSessionId: options.confirmedSessionId } : {}),
  });
}

/** Resolves once `child` has really exited — already-exited children resolve at
 *  once, so a test that asserts "its exit wrote nothing" cannot pass by
 *  checking before the exit landed. */
function exited(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once('exit', () => resolve());
  });
}

/** Sends `task` and resolves `seen` on the first text piece, so a test can act
 *  at a known point in the turn rather than after a fixed sleep. */
function sendUntilText(
  session: CliAgentSession,
  task: string,
  options: { signal?: AbortSignal } = {},
): { seen: Promise<void>; pending: Promise<CliAgentRunResult> } {
  let release!: () => void;
  const seen = new Promise<void>((resolve) => (release = resolve));
  const onEvent = (event: CliAgentEvent): void => {
    if (event.kind === 'text') release();
  };
  return { seen, pending: session.send(task, { ...options, onEvent }) };
}

describe('Antigravity warm session', () => {
  it('streams one reply piece by piece and answers the second turn from the first', async () => {
    const session = createSession({});
    const pieces: string[] = [];
    try {
      const first = await session.send('REPLY:Sure| the| answer| is 17.', {
        onEvent: (event) => {
          if (event.kind === 'text') pieces.push(event.text);
        },
      });
      expect(first.status).toBe('completed');
      expect(pieces).toEqual(['Sure', ' the', ' answer', ' is 17.', '\n']);
      expect(first.finalText).toBe('Sure the answer is 17.\n');
      expect(first.sessionId).toBe(FRESH_ID);
      expect(session.confirmedSessionId).toBe(FRESH_ID);

      const second = await session.send('RECALL_PREVIOUS');
      // Only one process kept the first turn's answer, so this is the proof the
      // second turn ran in it rather than in a cold one.
      expect(second.finalText).toBe('Sure the answer is 17.\n');
      expect(fake.children).toHaveLength(1);
      expect(session.state).toBe('idle');
    } finally {
      await session.dispose();
    }
  });

  it('relays the P3 tool step as a status line the progress summariser maps', async () => {
    const session = createSession({});
    const statuses: string[] = [];
    try {
      const result = await session.send('TRIGGER_TOOL', {
        onEvent: (event) => {
          if (event.kind === 'status') statuses.push(event.text);
        },
      });
      expect(result.status).toBe('completed');
      expect(statuses).toEqual(['[antigravity: run_command]']);
      expect(summarizeCliProgress('antigravity', statuses[0] ?? '')).toBe(
        'antigravity: running a command…',
      );
      expect(summarizeCliProgress('antigravity', '[antigravity: search_web]')).toBe(
        'antigravity: working…',
      );
    } finally {
      await session.dispose();
    }
  });

  it('ends the process on a stop during a turn and resumes the same conversation', async () => {
    const session = createSession({});
    const controller = new AbortController();
    try {
      const slow = sendUntilText(session, 'TRIGGER_SLOW', { signal: controller.signal });
      // The turn has reported its conversation id by now, so the cancel must
      // keep it and the next send must resume it.
      await slow.seen;
      controller.abort();
      expect((await slow.pending).status).toBe('cancelled');
      expect(session.confirmedSessionId).toBe(FRESH_ID);
      await exited(fake.children[0]!);

      const resumed = await session.send('TRIGGER_ECHO_ARGV');
      expect(fake.children).toHaveLength(2);
      expect(resumed.finalText).toContain(`--resume ${FRESH_ID}`);
    } finally {
      await session.dispose();
    }
  });

  it('carries a banner line, an event-less line and unknown steps through one turn', async () => {
    const session = createSession({});
    try {
      const result = await session.send('TRIGGER_ODDITIES REPLY:clean answer.');
      expect(result.status).toBe('completed');
      expect(result.finalText).toBe('clean answer.\n');
      expect(logged.warn).toEqual([]);
    } finally {
      await session.dispose();
    }
  });

  it('ends a non-SUCCESS result failed with the CLI own detail, not as gone', async () => {
    // A conversation the session already confirmed: a failed turn must not
    // clear it, so the next message resumes rather than starting cold.
    const session = createSession({ confirmedSessionId: FRESH_ID });
    try {
      const result = await session.send('TRIGGER_ERROR_RESULT');
      expect(result.status).toBe('failed');
      expect(result.error).toBe('quota window closed');
      expect(result.sessionGone).toBeUndefined();
      expect(result.sessionId).toBe(FRESH_ID);
      expect(session.confirmedSessionId).toBe(FRESH_ID);
    } finally {
      await session.dispose();
    }
  });

  it('ends a process that leaves without a result failed with the exit code', async () => {
    const session = createSession({});
    try {
      const result = await session.send('TRIGGER_EXIT');
      expect(result.status).toBe('failed');
      expect(result.error).toBe('Antigravity CLI exited with code 3.');
      expect(result.finalText).toBe('');
      // A failure the CLI caused itself gets exactly one channel line.
      await vi.waitFor(() => expect(logged.warn).toHaveLength(1));
      expect(logged.warn[0]).toContain('[cli-agent] antigravity failed:');
      expect(logged.warn[0]).toContain('code=3');
    } finally {
      await session.dispose();
    }
  });

  it('reports a missing executable as a start failure naming Antigravity', async () => {
    fake.behaviour = undefined;
    const session = createSession({ executable: 'forge_probe_missing_agy' });
    fake.behaviour = { spawnError: { code: 'ENOENT' } };
    try {
      const result = await session.send('probe');
      expect(result.status).toBe('failed');
      expect(result.error).toContain("Couldn't start Antigravity");
      expect(result.error).toContain('ENOENT');
      expect(result.error).toContain('forge_probe_missing_agy');
      expect(result.error).not.toContain('write failed');
    } finally {
      fake.behaviour = undefined;
      await session.dispose();
    }
  });

  it('drops a gone conversation: no id on the result, a fresh process next send, no warn line', async () => {
    const session = createSession({ confirmedSessionId: RESUMED_ID });
    try {
      const gone = await session.send('TRIGGER_GONE');
      expect(gone.status).toBe('failed');
      expect(gone.sessionGone).toBe(true);
      // The gone id must not travel back to the conversation record.
      expect(gone.sessionId).toBeUndefined();
      expect(session.confirmedSessionId).toBeUndefined();
      expect(gone.error).toBe(`conversation "${RESUMED_ID}" not found`);

      // Issued immediately: the old fake child is still alive (it exits 400 ms
      // after the ERROR result, as probe P6 measured), and the session must not
      // write to it while it dies.
      const second = await session.send('TRIGGER_ECHO_ARGV');
      expect(second.status).toBe('completed');
      expect(fake.children).toHaveLength(2);
      expect(second.finalText).toContain('-p=');
      expect(second.finalText).not.toContain('--resume');

      await exited(fake.children[0]!);
      // The dropped child's own code-1 exit is ours, so it adds no channel line
      // beside the error the turn already reported.
      expect(logged.warn).toEqual([]);
    } finally {
      await session.dispose();
    }
  });

  it('drops a resumed conversation that answers as a different one', async () => {
    const session = createSession({ confirmedSessionId: RESUMED_ID });
    try {
      const result = await session.send('TRIGGER_OTHER_CONVERSATION');
      expect(result.status).toBe('failed');
      expect(result.sessionGone).toBe(true);
      expect(result.sessionId).toBeUndefined();
      expect(session.confirmedSessionId).toBeUndefined();
      expect(result.error).toContain('but answered as');
    } finally {
      await session.dispose();
    }
  });
});
