import { describe, expect, it } from 'vitest';
import { antigravityAdapter } from '../../src/cliAgents/adapters/antigravityAdapter';
import { getCliAdapter } from '../../src/cliAgents/adapters/index';
import { CliAgentDriver } from '../../src/cliAgents/CliAgentDriver';
import { inferCliAgentName, type CliParseContext } from '../../src/cliAgents/types';
import { AgentBusConfigSchema } from '../../src/config/agentBusSchema';

function fakeContext() {
  const text: string[] = [];
  const status: string[] = [];
  let final: string | undefined;
  let error: string | undefined;
  let sessionId: string | undefined;
  const ctx: CliParseContext = {
    emitText: (value) => text.push(value),
    emitStatus: (value) => status.push(value),
    setFinal: (value) => {
      final = value;
    },
    appendFinal: (value) => {
      final = final ? `${final}\n${value}` : value;
    },
    setError: (value) => {
      error = value;
    },
    setSessionId: (value) => {
      sessionId = value;
    },
    markSessionGone: () => {},
  };
  return {
    ctx,
    text,
    status,
    final: () => final,
    error: () => error,
    sessionId: () => sessionId,
  };
}

describe('antigravityAdapter', () => {
  it('is registered in the CLI adapter registry and inferred from agy executables', () => {
    expect(getCliAdapter('antigravity')).toBe(antigravityAdapter);
    expect(inferCliAgentName('agy')).toBe('antigravity');
    expect(inferCliAgentName('C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe')).toBe(
      'antigravity',
    );
    expect(inferCliAgentName('/usr/local/bin/antigravity')).toBe('antigravity');
  });

  it('builds one-shot argv with -p, --output-format json, the permission flag, never --sandbox, and optional --resume/--model/--effort', () => {
    expect(antigravityAdapter.buildArgs('reply with only: ok')).toEqual([
      '-p',
      'reply with only: ok',
      '--output-format',
      'json',
      '--dangerously-skip-permissions',
    ]);

    expect(
      antigravityAdapter.buildArgs('follow up', {
        sessionId: '4392d5af-5b38-44de-b7e7-d97655d407f1',
        model: 'gemini-2.5-pro',
        effort: 'high',
      }),
    ).toEqual([
      '-p',
      'follow up',
      '--output-format',
      'json',
      '--dangerously-skip-permissions',
      '--resume',
      '4392d5af-5b38-44de-b7e7-d97655d407f1',
      '--model',
      'gemini-2.5-pro',
      '--effort',
      'high',
    ]);
  });

  // The phase-2 IDE route writes into the owner's Antigravity IDE chat by
  // pointing the CLI at the IDE's conversation store. This argv is the one P5
  // measured (agy 1.5.28, 2026-12-10): `--app_data_dir` is a hidden flag, spelled
  // with underscores only, and it follows `--effort`.
  it('adds --app_data_dir after the other flags when a store is named', () => {
    expect(
      antigravityAdapter.buildArgs('reply with only: PONG-P5', {
        sessionId: 'ba592fe9-dd30-4f76-b24a-ca9b25bd03bd',
        model: 'gemini-4-carbon-low',
        effort: 'low',
        appDataDir: 'antigravity',
      }),
    ).toEqual([
      '-p',
      'reply with only: PONG-P5',
      '--output-format',
      'json',
      '--dangerously-skip-permissions',
      '--resume',
      'ba592fe9-dd30-4f76-b24a-ca9b25bd03bd',
      '--model',
      'gemini-4-carbon-low',
      '--effort',
      'low',
      '--app_data_dir',
      'antigravity',
    ]);
  });

  it('parses the verified live agy JSON output with conversation_id, SUCCESS status, and response', () => {
    const state = fakeContext();
    antigravityAdapter.handleLine(
      JSON.stringify({
        conversation_id: '4392d5af-5b38-44de-b7e7-d97655d407f1',
        status: 'SUCCESS',
        response: 'ok\n',
        duration_seconds: 3.539,
        num_turns: 1,
        usage: {
          input_tokens: 17067,
          output_tokens: 23,
          thinking_tokens: 21,
          cache_read_tokens: 0,
          total_tokens: 17090,
        },
      }),
      state.ctx,
    );
    expect(state.sessionId()).toBe('4392d5af-5b38-44de-b7e7-d97655d407f1');
    expect(state.final()).toBe('ok\n');
    expect(state.text).toEqual(['ok\n']);
    expect(state.error()).toBeUndefined();
  });

  it('surfaces non-SUCCESS status clearly without falling back to a completed reply', () => {
    const withError = fakeContext();
    antigravityAdapter.handleLine(
      JSON.stringify({
        conversation_id: '4392d5af-5b38-44de-b7e7-d97655d407f1',
        status: 'ERROR',
        error: 'Session not found',
      }),
      withError.ctx,
    );
    expect(withError.sessionId()).toBe('4392d5af-5b38-44de-b7e7-d97655d407f1');
    expect(withError.error()).toBe('Session not found');
    expect(withError.final()).toBeUndefined();

    const statusOnly = fakeContext();
    antigravityAdapter.handleLine(JSON.stringify({ status: 'FAILED' }), statusOnly.ctx);
    expect(statusOnly.error()).toBe('Antigravity CLI returned status "FAILED".');
  });

  it('surfaces invalid JSON and missing string response as errors', () => {
    const badJson = fakeContext();
    antigravityAdapter.handleLine('not json at all', badJson.ctx);
    expect(badJson.error()).toBe('Antigravity CLI emitted invalid JSON output.');

    const missingResponse = fakeContext();
    antigravityAdapter.handleLine(
      JSON.stringify({
        conversation_id: '4392d5af-5b38-44de-b7e7-d97655d407f1',
        status: 'SUCCESS',
      }),
      missingResponse.ctx,
    );
    expect(missingResponse.error()).toBe(
      'Antigravity CLI JSON output is missing a string response.',
    );
  });

  it('surfaces non-zero exit through CliAgentDriver', async () => {
    const driver = new CliAgentDriver();
    const result = await driver.run({
      cliName: 'antigravity',
      executable: process.execPath,
      argsPrefix: ['-e', 'process.stderr.write("agy boom"); process.exit(2);', '--'],
      task: 'hello',
      cwd: process.cwd(),
    });
    expect(result.status).toBe('failed');
    expect(result.error).toContain('antigravity CLI exited with code 2');
    expect(result.error).toContain('agy boom');
  });
});

describe('AgentBusConfigSchema: antigravity keys', () => {
  it('defaults antigravity_cli to agy and leaves model/effort optional', () => {
    const parsed = AgentBusConfigSchema.parse({});
    expect(parsed?.antigravity_cli).toBe('agy');
    expect(parsed?.antigravity_model).toBeUndefined();
    expect(parsed?.antigravity_effort).toBeUndefined();
  });

  it('accepts configured antigravity_cli, antigravity_model, and antigravity_effort', () => {
    const parsed = AgentBusConfigSchema.parse({
      antigravity_cli: 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe',
      antigravity_model: 'gemini-2.5-pro',
      antigravity_effort: 'xhigh',
    });
    expect(parsed).toMatchObject({
      antigravity_cli: 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe',
      antigravity_model: 'gemini-2.5-pro',
      antigravity_effort: 'xhigh',
    });
  });

  it('rejects antigravity_effort outside the supported enum', () => {
    expect(() => AgentBusConfigSchema.parse({ antigravity_effort: 'ultra' })).toThrow();
  });
});
