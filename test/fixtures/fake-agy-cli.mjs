// Fake `agy` CLI for tests. Never spawns the real CLI.
//
// Speaks the stream-json protocol agy 1.5.28 prints for
//   --input-format stream-json --output-format stream-json --dangerously-skip-permissions -p=
// The event lines are the ones recorded in the phase-0 probes of
// docs/plans/ANTIGRAVITY_CHAT_MODEL_PLAN.md: P0 (two turns in one process),
// P1(a) (an unknown `--resume`), P3 (a tool step) and P6 (agy exiting by
// itself after that ERROR result). Behaviour is chosen by a sentinel substring
// in the user message, as the Claude fixture does.
import readline from 'node:readline';

const argv = process.argv.slice(2);
const resumeIndex = argv.indexOf('--resume');
// A resumed agy echoes the id it was given; a fresh one reports the one it made.
const CONVERSATION_ID =
  resumeIndex !== -1 ? argv[resumeIndex + 1] : 'da1090e6-af71-470e-85c3-b2952cf85d0f';

function line(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function step(index, state, stepType, extra) {
  line({
    event: 'step_update',
    step_update: {
      conversation_id: CONVERSATION_ID,
      step_index: index,
      state,
      step_type: stepType,
      ...extra,
    },
  });
}

function result(status, extra) {
  line({ event: 'result', result: { conversation_id: CONVERSATION_ID, status, ...extra } });
}

const ZERO_USAGE = {
  input_tokens: 0,
  output_tokens: 0,
  thinking_tokens: 0,
  cache_read_tokens: 0,
  total_tokens: 0,
};

// `init` carries the conversation id and arrives once per process — for this
// fake, on the first message, which is when the session has a turn to learn it
// from (a turn cancelled before it would arrive leaves no id, exactly as a real
// agy killed that early would).
let initialized = false;
function emitInit() {
  if (initialized) return;
  initialized = true;
  line({
    event: 'init',
    conversation_id: CONVERSATION_ID,
    init: { model: 'gemini-4-carbon-low', cwd: process.cwd(), tools: [] },
  });
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let stepIndex = 0;
/** What the previous turn answered, so a second turn can answer from the first. */
let previousResponse;

input.on('line', (raw) => {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return; // not a protocol frame
  }
  if (msg.event !== 'user' || typeof msg.message?.content !== 'string') return;
  const text = msg.message.content;
  emitInit();
  step(stepIndex++, 'DONE', 'user_input');

  if (text.includes('TRIGGER_GONE')) {
    // P1(a), verbatim: the id echoed back, `finished_reason: "error"`, and no
    // `init` before it when the resume fails at once.
    result('ERROR', {
      response: '',
      error: `conversation "${CONVERSATION_ID}" not found`,
      duration_seconds: 0.0003453,
      num_turns: 0,
      usage: ZERO_USAGE,
      finished_reason: 'error',
    });
    // P6: agy then exits by itself, code 1, with stdin still open.
    setTimeout(() => process.exit(1), 400);
    return;
  }
  if (text.includes('TRIGGER_SLOW')) {
    // Hold the turn open; the caller's cancel must end the process. A piece of
    // text first, so a test can wait for the session to have seen `init`.
    step(stepIndex, 'ACTIVE', 'agent_response', { text_delta: 'waiting' });
    return;
  }
  if (text.includes('TRIGGER_TOOL')) {
    // P3: an empty DONE `agent_response` step, then the tool step ACTIVE with
    // `tool_name`, then that step's DONE event carrying the output.
    step(stepIndex++, 'DONE', 'agent_response', { text_delta: '' });
    step(stepIndex++, 'ACTIVE', 'tool', {
      tool_name: 'run_command',
      tool_info: {
        name: 'run_command',
        parameters: { CommandLine: 'Get-ChildItem -File -Recurse -Force' },
      },
    });
    step(stepIndex++, 'DONE', 'tool', {
      duration_seconds: 0.31,
      tool_info: { output: 'README.md\nsrc\n' },
    });
    result('SUCCESS', { response: 'README.md and src.\n', num_turns: 1, usage: ZERO_USAGE });
    return;
  }
  if (text.includes('TRIGGER_ODDITIES')) {
    // Things a stream can carry that must not fail a turn: a banner line that
    // is not JSON, JSON with no `event`, a step type and a state Forge never
    // measured, and a DONE `agent_response` with no `text_delta` (P3).
    process.stdout.write('agy: notice — update available\n');
    line({ some: 'field', no_event: true });
    step(stepIndex++, 'ACTIVE', 'mystery_step', { text_delta: 'ignored' });
    step(stepIndex++, 'PENDING', 'agent_response', { text_delta: 'ignored too' });
    step(stepIndex++, 'DONE', 'agent_response');
  }
  if (text.includes('TRIGGER_ERROR_RESULT')) {
    result('FAILED', { response: '', error: 'quota window closed', num_turns: 1 });
    return;
  }
  if (text.includes('TRIGGER_EXIT')) {
    // The process leaves mid-turn without ever sending a `result`.
    process.exit(3);
  }
  if (text.includes('TRIGGER_NO_RESPONSE')) {
    result('SUCCESS', { num_turns: 1, usage: ZERO_USAGE });
    return;
  }
  if (text.includes('TRIGGER_OTHER_CONVERSATION')) {
    // A resume that answers as a different conversation than it was given.
    line({
      event: 'result',
      result: {
        conversation_id: '00000000-0000-4000-8000-000000000000',
        status: 'SUCCESS',
        response: 'a different conversation\n',
        num_turns: 1,
      },
    });
    return;
  }
  if (text.includes('TRIGGER_ECHO_ARGV')) {
    result('SUCCESS', { response: `argv=${argv.join(' ')}\n`, num_turns: 1, usage: ZERO_USAGE });
    return;
  }
  if (text.includes('RECALL_PREVIOUS')) {
    // Answered from the first turn: only one process keeps that memory.
    previousResponse ??= '(nothing to recall)';
    result('SUCCESS', { response: previousResponse, num_turns: 2, usage: ZERO_USAGE });
    return;
  }

  // The P0 turn shape: reply pieces in `ACTIVE` steps, a final `DONE` step
  // carrying `text_delta: "\n"`, then the result. `REPLY:a|b` picks the pieces.
  const requested = text.match(/REPLY:(.*)/)?.[1] ?? 'OK';
  const pieces = requested.split('|');
  let answered = '';
  for (const piece of pieces) {
    answered += piece;
    step(stepIndex, 'ACTIVE', 'agent_response', { text_delta: piece });
  }
  step(stepIndex++, 'DONE', 'agent_response', {
    text_delta: '\n',
    duration_seconds: 5.373941,
    usage: { input_tokens: 2187, output_tokens: 2, thinking_tokens: 0, cache_read_tokens: 7606, total_tokens: 2189 },
  });
  answered += '\n';
  previousResponse = answered;
  result('SUCCESS', {
    response: answered,
    duration_seconds: 5.4426713,
    num_turns: 1,
    usage: { input_tokens: 2187, output_tokens: 2, thinking_tokens: 0, cache_read_tokens: 7606, total_tokens: 2189 },
  });
});
