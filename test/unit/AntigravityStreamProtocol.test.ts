import { describe, expect, it } from 'vitest';
import {
  createAntigravityStreamProtocol,
  isAntigravityConversationNotFound,
} from '../../src/cliAgents/adapters/antigravityStreamProtocol';
import type { CliParseContext } from '../../src/cliAgents/types';

const CONVERSATION_ID = 'da1090e6-af71-470e-85c3-b2952cf85d0f';
const RESUMED_ID = '11111111-2222-4333-8444-555555555555';

/** The parse context, recording the order of the terminal calls: a protocol
 *  that reports a gone conversation after `setError` loses the flag, because
 *  `setError` finishes the turn and resolves the result at once. */
function fakeContext() {
  const text: string[] = [];
  const status: string[] = [];
  const terminalCalls: string[] = [];
  let final: string | undefined;
  let error: string | undefined;
  let sessionId: string | undefined;
  let gone = false;
  const ctx: CliParseContext = {
    emitText: (piece) => text.push(piece),
    emitStatus: (line) => status.push(line),
    setFinal: (value) => {
      terminalCalls.push('setFinal');
      final = value;
    },
    appendFinal: (value) => {
      final = final ? `${final}\n${value}` : value;
    },
    setError: (value) => {
      terminalCalls.push('setError');
      error = value;
    },
    setSessionId: (value) => {
      sessionId = value;
    },
    markSessionGone: () => {
      terminalCalls.push('markSessionGone');
      gone = true;
    },
  };
  return {
    ctx,
    text,
    status,
    terminalCalls,
    final: () => final,
    error: () => error,
    sessionId: () => sessionId,
    gone: () => gone,
  };
}

/** The P0 turn, event line by event line, as agy 1.5.28 printed it. */
function p0Lines(): string[] {
  return [
    JSON.stringify({
      event: 'init',
      conversation_id: CONVERSATION_ID,
      init: { model: 'gemini-4-carbon-low', cwd: 'C:\\scratch\\agy-probe-cwd', tools: [] },
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: CONVERSATION_ID,
        step_index: 0,
        state: 'DONE',
        step_type: 'user_input',
      },
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: CONVERSATION_ID,
        step_index: 1,
        state: 'ACTIVE',
        step_type: 'agent_response',
        text_delta: 'OK',
      },
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: CONVERSATION_ID,
        step_index: 1,
        state: 'DONE',
        step_type: 'agent_response',
        text_delta: '\n',
        duration_seconds: 5.373941,
        usage: {
          input_tokens: 2187,
          output_tokens: 2,
          thinking_tokens: 0,
          cache_read_tokens: 7606,
          total_tokens: 2189,
        },
      },
    }),
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: CONVERSATION_ID,
        status: 'SUCCESS',
        response: 'OK\n',
        duration_seconds: 5.4426713,
        num_turns: 1,
        usage: {
          input_tokens: 2187,
          output_tokens: 2,
          thinking_tokens: 0,
          cache_read_tokens: 7606,
          total_tokens: 2189,
        },
      },
    }),
  ];
}

function feed(protocol: ReturnType<typeof createAntigravityStreamProtocol>, lines: string[]) {
  const state = fakeContext();
  for (const line of lines) protocol.handleLine(line, state.ctx);
  return state;
}

describe('antigravityStreamProtocol argv', () => {
  it('pins the argv the phase ships, with no --sandbox and -p= last', () => {
    const protocol = createAntigravityStreamProtocol();
    expect(protocol.buildArgs({ requestedId: 'chosen-uuid' }).join(' ')).toBe(
      '--input-format stream-json --output-format stream-json --dangerously-skip-permissions -p=',
    );
    expect(
      protocol
        .buildArgs({
          confirmedId: RESUMED_ID,
          requestedId: 'chosen-uuid',
          model: 'gemini-4-hydrogen-medium',
        })
        .join(' '),
    ).toBe(
      '--input-format stream-json --output-format stream-json --dangerously-skip-permissions' +
        ` --resume ${RESUMED_ID} --model gemini-4-hydrogen-medium -p=`,
    );
    expect(protocol.buildArgs({ requestedId: 'chosen-uuid' })).not.toContain('--sandbox');
  });

  it('ignores the requested id: agy reports the conversation it made', () => {
    const args = createAntigravityStreamProtocol().buildArgs({ requestedId: 'chosen-uuid' });
    expect(args).not.toContain('chosen-uuid');
    expect(args).not.toContain('--session-id');
  });

  it('sets no environment variable and writes the user line agy takes', () => {
    const protocol = createAntigravityStreamProtocol();
    expect(protocol.env).toEqual({});
    expect(protocol.encodeUserMessage('say hi')).toBe(
      '{"event":"user","message":{"content":"say hi"}}',
    );
    expect(protocol.label).toBe('Antigravity');
    expect(protocol.logName).toBe('antigravity');
  });
});

describe('antigravityStreamProtocol parser', () => {
  it('streams the P0 text pieces, adopts the conversation id and closes the turn', () => {
    const protocol = createAntigravityStreamProtocol();
    const state = feed(protocol, p0Lines());
    expect(state.text).toEqual(['OK', '\n']);
    expect(state.status).toEqual([]);
    expect(state.sessionId()).toBe(CONVERSATION_ID);
    expect(state.final()).toBe('OK\n');
    expect(state.error()).toBeUndefined();
    expect(state.gone()).toBe(false);
  });

  it('emits the final DONE step text_delta and ignores a DONE step without one', () => {
    const protocol = createAntigravityStreamProtocol();
    const state = fakeContext();
    protocol.handleLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: CONVERSATION_ID,
          step_index: 1,
          state: 'DONE',
          step_type: 'agent_response',
        },
      }),
      state.ctx,
    );
    expect(state.text).toEqual([]);
    protocol.handleLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: CONVERSATION_ID,
          step_index: 1,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: '\n',
        },
      }),
      state.ctx,
    );
    expect(state.text).toEqual(['\n']);
  });

  it('ignores user_input, system_message, an unknown step_type and an unknown state', () => {
    const protocol = createAntigravityStreamProtocol();
    const state = fakeContext();
    for (const [stepType, stateName] of [
      ['user_input', 'DONE'],
      ['system_message', 'ACTIVE'],
      ['mystery_step', 'ACTIVE'],
      ['agent_response', 'PENDING'],
    ] as const) {
      protocol.handleLine(
        JSON.stringify({
          event: 'step_update',
          step_update: {
            conversation_id: CONVERSATION_ID,
            step_index: 0,
            state: stateName,
            step_type: stepType,
            text_delta: 'should be ignored',
          },
        }),
        state.ctx,
      );
    }
    expect(state.text).toEqual([]);
    expect(state.status).toEqual([]);
    expect(state.error()).toBeUndefined();
  });

  it('turns the P3 tool step into one status line and ignores its DONE event', () => {
    const protocol = createAntigravityStreamProtocol();
    const state = feed(protocol, [
      '{"event":"step_update","step_update":{"conversation_id":"f7e2ddaa-780e-4a64-ba5d-fd6d6d978c20","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"Get-ChildItem -File -Recurse -Force"}}}}',
      '{"event":"step_update","step_update":{"conversation_id":"f7e2ddaa-780e-4a64-ba5d-fd6d6d978c20","step_index":2,"state":"DONE","step_type":"tool","duration_seconds":0.31,"tool_info":{"output":"README.md\\n"}}}',
    ]);
    expect(state.status).toEqual(['[antigravity: run_command]']);
    expect(state.error()).toBeUndefined();
  });

  it('ignores a non-JSON line and JSON with no event field', () => {
    const protocol = createAntigravityStreamProtocol();
    const state = feed(protocol, [
      'agy: notice — an update is available',
      '{"some":"field","no_event":true}',
      '["an","array"]',
      ...p0Lines(),
    ]);
    expect(state.error()).toBeUndefined();
    expect(state.text).toEqual(['OK', '\n']);
    expect(state.final()).toBe('OK\n');
  });

  it('reports the P1(a) not-found result as gone, marking the id before failing the turn', () => {
    const protocol = createAntigravityStreamProtocol();
    protocol.buildArgs({ confirmedId: RESUMED_ID, requestedId: 'chosen-uuid' });
    const state = feed(protocol, [
      '{"event":"result","result":{"conversation_id":"11111111-2222-4333-8444-555555555555","status":"ERROR","response":"","error":"conversation \\"11111111-2222-4333-8444-555555555555\\" not found","duration_seconds":0.0003453,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"finished_reason":"error"}}',
    ]);
    expect(state.gone()).toBe(true);
    // The order is the whole contract: `setError` resolves the turn, so a flag
    // set after it would never reach the result.
    expect(state.terminalCalls).toEqual(['markSessionGone', 'setError']);
    expect(state.error()).toBe(`conversation "${RESUMED_ID}" not found`);
    expect(state.final()).toBeUndefined();
  });

  it('fails any other non-SUCCESS result with its own detail, and does not call it gone', () => {
    const protocol = createAntigravityStreamProtocol();
    const withError = feed(protocol, [
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: CONVERSATION_ID,
          status: 'FAILED',
          response: '',
          error: 'quota window closed',
        },
      }),
    ]);
    expect(withError.error()).toBe('quota window closed');
    expect(withError.gone()).toBe(false);

    const statusOnly = feed(protocol, [
      JSON.stringify({
        event: 'result',
        result: { conversation_id: CONVERSATION_ID, status: 'UNKNOWN_STATE' },
      }),
    ]);
    expect(statusOnly.error()).toBe('Antigravity CLI returned status "UNKNOWN_STATE".');
    expect(statusOnly.gone()).toBe(false);
  });

  it('refuses a SUCCESS result that carries no string response', () => {
    const state = feed(createAntigravityStreamProtocol(), [
      JSON.stringify({
        event: 'result',
        result: { conversation_id: CONVERSATION_ID, status: 'SUCCESS' },
      }),
    ]);
    expect(state.error()).toBe('Antigravity CLI reported SUCCESS without a string response.');
    expect(state.final()).toBeUndefined();
  });

  it('calls a resumed conversation that answers as a different one gone', () => {
    const protocol = createAntigravityStreamProtocol();
    protocol.buildArgs({ confirmedId: RESUMED_ID, requestedId: 'chosen-uuid' });
    const state = feed(protocol, [
      JSON.stringify({ event: 'init', conversation_id: '00000000-0000-4000-8000-000000000000' }),
    ]);
    expect(state.gone()).toBe(true);
    expect(state.terminalCalls).toEqual(['markSessionGone', 'setError']);
    expect(state.sessionId()).toBeUndefined();

    const fresh = feed(createAntigravityStreamProtocol(), [
      JSON.stringify({ event: 'init', conversation_id: CONVERSATION_ID }),
    ]);
    // A new conversation adopts whatever id agy made, with no guard to fire.
    expect(fresh.sessionId()).toBe(CONVERSATION_ID);
    expect(fresh.gone()).toBe(false);
  });
});

describe('isAntigravityConversationNotFound', () => {
  it('matches agy own not-found text anywhere in the message', () => {
    expect(isAntigravityConversationNotFound('conversation "abc" not found')).toBe(true);
    expect(isAntigravityConversationNotFound('error: conversation "11111111-2222" not found')).toBe(
      true,
    );
  });

  it('does not match other failures', () => {
    expect(isAntigravityConversationNotFound('quota window closed')).toBe(false);
    expect(isAntigravityConversationNotFound('session abc not found')).toBe(false);
    expect(isAntigravityConversationNotFound('conversation  abc not found')).toBe(false);
  });
});
