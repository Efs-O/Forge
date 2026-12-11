import { describe, expect, it } from 'vitest';
import { claudeAdapter } from '../../src/cliAgents/adapters/claudeAdapter';
import { codexAdapter } from '../../src/cliAgents/adapters/codexAdapter';
import { copilotAdapter } from '../../src/cliAgents/adapters/copilotAdapter';
import { inferCliAgentName } from '../../src/cliAgents/types';
import type { CliParseContext } from '../../src/cliAgents/types';

function fakeContext() {
  const text: string[] = [];
  const status: string[] = [];
  let final: string | undefined;
  let error: string | undefined;
  let sessionId: string | undefined;
  const ctx: CliParseContext = {
    emitText: (t) => text.push(t),
    emitStatus: (t) => status.push(t),
    setFinal: (t) => {
      final = t;
    },
    appendFinal: (t) => {
      final = final ? `${final}\n${t}` : t;
    },
    setError: (t) => {
      error = t;
    },
    setSessionId: (id) => {
      sessionId = id;
    },
    markSessionGone: () => {},
  };
  return { ctx, text, status, final: () => final, error: () => error, sessionId: () => sessionId };
}

it('passes a task-scoped Codex model and effort as argv without changing CLI config', () => {
  expect(
    codexAdapter.buildArgs('Review this task', { model: 'runtime-model', effort: 'ultra' }),
  ).toEqual([
    'exec',
    'Review this task',
    '--json',
    '--skip-git-repo-check',
    '--sandbox',
    'danger-full-access',
    '--model',
    'runtime-model',
    '-c',
    'model_reasoning_effort="ultra"',
  ]);
  expect(codexAdapter.buildArgs('Next task')).not.toContain('--model');
  expect(codexAdapter.buildArgs('Next task')).not.toContain('-c');
});

describe('claudeAdapter', () => {
  // Forge launches the CLI and then gets out of its way: Claude owns its own
  // tools and agent loop, so no permission narrowing and no allow-list. `plan`
  // in particular must never appear — it deadlocks under `-p`.
  it('builds unrestricted argv with no tool allow-list and never plan mode', () => {
    const args = claudeAdapter.buildArgs('do it');
    expect(args).toEqual([
      '-p',
      'do it',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'bypassPermissions',
    ]);
    expect(args).not.toContain('plan');
    expect(args).not.toContain('--allowedTools');
    expect(args).not.toContain('acceptEdits');
  });

  it('resumes the same session and selects the configured model', () => {
    const args = claudeAdapter.buildArgs('continue', {
      sessionId: 'session-1',
      model: 'opus',
    });
    expect(args).toContain('--resume');
    expect(args).toContain('session-1');
    expect(args).toContain('--model');
    expect(args).toContain('opus');
  });

  it('uses the requested persistent id and chat title for a new linked session', () => {
    const args = claudeAdapter.buildArgs('first ask', {
      createSessionId: 'uuid-1',
      sessionTitle: 'Forge · Design chat',
    });
    expect(args).toContain('--session-id');
    expect(args).toContain('uuid-1');
    expect(args).toContain('-n');
    expect(args).toContain('Forge · Design chat');
  });

  it('captures the persistent session id', () => {
    const state = fakeContext();
    claudeAdapter.handleLine(
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-session' }),
      state.ctx,
    );
    expect(state.sessionId()).toBe('claude-session');
  });

  // 2026-11-17 laptop fresh-install test (finding 11): a `claude --resume` of a
  // session id that only exists on another machine failed with the generic
  // "reported an error result", because Claude Code answers that with `errors`,
  // not `result`. The real reason has to reach `isGoneMessage`, or the link is
  // never unlinked and every later ask fails the same way.
  it("reports the CLI's own reason for a failed result, from errors[]", () => {
    const state = fakeContext();
    claudeAdapter.handleLine(
      '{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["No conversation found with session ID: 00000000-0000-4000-8000-000000000001"]}',
      state.ctx,
    );
    expect(state.error()).toBe(
      'No conversation found with session ID: 00000000-0000-4000-8000-000000000001',
    );
    expect(state.final()).toBeUndefined();
    const two = fakeContext();
    claudeAdapter.handleLine(
      JSON.stringify({ type: 'result', is_error: true, errors: ['first reason', 'second reason'] }),
      two.ctx,
    );
    expect(two.error()).toBe('first reason; second reason');
    const none = fakeContext();
    claudeAdapter.handleLine(
      JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true }),
      none.ctx,
    );
    expect(none.error()).toBe('claude CLI reported an error result.');
    const resultWins = fakeContext();
    claudeAdapter.handleLine(
      JSON.stringify({
        type: 'result',
        is_error: true,
        result: 'it failed here',
        errors: ['ignored'],
      }),
      resultWins.ctx,
    );
    expect(resultWins.error()).toBe('it failed here');
  });

  it('ignores non-JSON and unknown-type lines without throwing', () => {
    const { ctx, text } = fakeContext();
    expect(() => claudeAdapter.handleLine('not json', ctx)).not.toThrow();
    expect(() => claudeAdapter.handleLine('{"type":"system"}', ctx)).not.toThrow();
    expect(text).toEqual([]);
  });
});

describe('codexAdapter', () => {
  it('builds unrestricted argv for a one-shot run', () => {
    expect(codexAdapter.buildArgs('do it')).toEqual([
      'exec',
      'do it',
      '--json',
      '--skip-git-repo-check',
      '--sandbox',
      'danger-full-access',
    ]);
  });

  // codex exec refuses to start outside a trusted git repo, which fails every
  // run in a non-git workspace.
  it('always skips the git repo check so non-git workspaces can run', () => {
    expect(codexAdapter.buildArgs('do it')).toContain('--skip-git-repo-check');
    expect(codexAdapter.buildArgs('continue', { sessionId: 't-1' })).toContain(
      '--skip-git-repo-check',
    );
  });

  it('uses exec resume for an existing thread and selects the configured model', () => {
    expect(codexAdapter.buildArgs('continue', { sessionId: 'thread-1', model: 'gpt-5' })).toEqual([
      'exec',
      'resume',
      'thread-1',
      'continue',
      '--json',
      '--skip-git-repo-check',
      '--model',
      'gpt-5',
    ]);
  });

  it('captures the persistent thread id', () => {
    const state = fakeContext();
    codexAdapter.handleLine(
      JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread' }),
      state.ctx,
    );
    expect(state.sessionId()).toBe('codex-thread');
  });

  it('ignores non-JSON lines without throwing', () => {
    const { ctx } = fakeContext();
    expect(() => codexAdapter.handleLine('not json', ctx)).not.toThrow();
  });

  it('parses current item-based JSONL agent messages', () => {
    const state = fakeContext();
    codexAdapter.handleLine(
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'item_0', type: 'agent_message', text: 'Finished.' },
      }),
      state.ctx,
    );
    expect(state.text).toEqual(['Finished.']);
    expect(state.final()).toBe('Finished.');
  });

  it('parses current item-based command and file-change activity', () => {
    const state = fakeContext();
    codexAdapter.handleLine(
      JSON.stringify({
        type: 'item.started',
        item: { id: 'item_1', type: 'command_execution', command: 'npm test' },
      }),
      state.ctx,
    );
    codexAdapter.handleLine(
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'file_change', changes: [{ path: 'src/foo.ts', kind: 'update' }] },
      }),
      state.ctx,
    );
    expect(state.status).toEqual(['[codex: exec npm test]', '[codex: edit src/foo.ts]']);
  });

  it('surfaces current turn.failed errors', () => {
    const state = fakeContext();
    codexAdapter.handleLine(
      JSON.stringify({ type: 'turn.failed', error: { message: 'request failed' } }),
      state.ctx,
    );
    expect(state.error()).toBe('request failed');
  });
});

describe('copilotAdapter', () => {
  it('creates chat-linked sessions with the supplied title, model, and permissions', () => {
    expect(
      copilotAdapter.buildArgs('first ask', {
        createSessionId: 'uuid-2',
        sessionTitle: 'Forge · Design chat',
        model: 'auto',
      }),
    ).toEqual([
      '-p',
      'first ask',
      '--silent',
      '--no-remote',
      '--disable-builtin-mcps',
      '--allow-all',
      '--session-id',
      'uuid-2',
      '-n',
      'Forge · Design chat',
      '--model',
      'auto',
    ]);
  });

  it('resumes chat-linked sessions with the configured model and permissions', () => {
    expect(
      copilotAdapter.buildArgs('continue', { sessionId: 'session-2', model: 'model-x' }),
    ).toEqual([
      '-p',
      'continue',
      '--silent',
      '--no-remote',
      '--disable-builtin-mcps',
      '--allow-all',
      '--resume',
      'session-2',
      '--model',
      'model-x',
    ]);
  });

  it('accumulates the complete multiline reply', () => {
    const state = fakeContext();
    copilotAdapter.handleLine('first line', state.ctx);
    copilotAdapter.handleLine('second line', state.ctx);
    expect(state.final()).toBe('first line\nsecond line');
    expect(state.text).toEqual(['first line\n', 'second line\n']);
  });
});

describe('inferCliAgentName', () => {
  it('infers codex from a bare name', () => {
    expect(inferCliAgentName('codex')).toBe('codex');
  });

  it('infers codex from an absolute path with an extension', () => {
    expect(inferCliAgentName('C:\\tools\\codex.exe')).toBe('codex');
  });

  it('infers copilot from a bare name and a Windows shim path', () => {
    expect(inferCliAgentName('copilot')).toBe('copilot');
    expect(inferCliAgentName('C:\\Users\\me\\AppData\\Roaming\\npm\\copilot.cmd')).toBe('copilot');
  });

  it('infers claude from a bare name', () => {
    expect(inferCliAgentName('claude')).toBe('claude');
  });

  it('throws on an ambiguous name instead of defaulting to claude', () => {
    expect(() => inferCliAgentName('/usr/local/bin/my-custom-agent')).toThrow(
      'Cannot infer the CLI agent',
    );
  });
});
