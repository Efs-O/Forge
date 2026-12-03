// Fake `codex exec <task> --json` for tests. Never spawns the real CLI — see
// CliAgentDriver.test.ts. Behavior is chosen by a sentinel substring anywhere
// in argv, independent of exact flag position.
import readline from 'node:readline';

const argv = process.argv.slice(2).join(' ');

function line(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

if (process.argv.includes('app-server')) {
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const hasForgeFullAccessOverride = process.argv.includes('sandbox_mode="danger-full-access"');
  const hasForgeNeverApprovalOverride = process.argv.includes('approval_policy="never"');
  let threadId = 'fixture-thread-id';
  let turn = 0;
  let activeTurn;
  let historyOnlyFinalMessage;
let failHistoryRead = false;
  let pendingApproval;
  input.on('line', (raw) => {
    const message = JSON.parse(raw);
    if (message.id === 900 && pendingApproval) {
      const decision = message.result?.decision;
      line({
        method: 'item/agentMessage/delta',
        params: {
          threadId,
          turnId: activeTurn,
          itemId: `approval-message-${turn}`,
          delta: `Approval ${decision}`,
        },
      });
      line({
        method: 'turn/completed',
        params: { threadId, turn: { id: activeTurn, status: 'completed' } },
      });
      pendingApproval = undefined;
      return;
    }
    if (message.method === 'initialized') return;
    if (message.method === 'initialize') {
      // A daemon that starts, accepts the connection and then never answers
      // `initialize` — the blocked cold start a Stop has to be able to end.
      if (process.argv.includes('NEVER_ANSWER_INITIALIZE')) return;
      line({ id: message.id, result: { userAgent: 'fake-codex' } });
      return;
    }
    if (message.method === 'thread/start') {
      if (process.argv.includes('REQUIRE_FORGE_FULL_ACCESS') && !hasForgeFullAccessOverride) {
        line({ id: message.id, error: { message: 'missing Forge full-access override' } });
        return;
      }
      if (
        process.argv.includes('REQUIRE_FORGE_NEVER_APPROVAL') &&
        (!hasForgeNeverApprovalOverride || message.params.approvalPolicy !== 'never')
      ) {
        line({ id: message.id, error: { message: 'missing Forge never approval policy' } });
        return;
      }
      line({ id: message.id, result: { thread: { id: threadId } } });
      return;
    }
    if (message.method === 'thread/resume') {
      if (process.argv.includes('REQUIRE_FORGE_RESUME_MODEL')) {
        if (message.params.model !== 'gpt-6-luna') {
          line({ id: message.id, error: { message: 'missing Forge resume model override' } });
          return;
        }
      }
      if (process.argv.includes('REQUIRE_FORGE_RESUME_EFFORT')) {
        if (message.params.config?.model_reasoning_effort !== 'xhigh') {
          line({ id: message.id, error: { message: 'missing Forge resume effort override' } });
          return;
        }
      }
      if (process.argv.includes('REQUIRE_FORGE_RESUME_BARE')) {
        if (message.params.model !== undefined || message.params.config !== undefined) {
          line({ id: message.id, error: { message: 'unexpected Forge resume override' } });
          return;
        }
      }
      threadId = message.params.threadId;
      line({ id: message.id, result: { thread: { id: threadId } } });
      return;
    }
    if (message.method === 'thread/read') {
      if (failHistoryRead) {
        line({ id: message.id, error: { code: -32603, message: 'fixture history read failed' } });
        return;
      }
      if (message.params.threadId === 'threadless-reply') {
        line({ id: message.id, result: {} });
        return;
      }
      if (message.params.threadId === 'missing-thread') {
        line({
          id: message.id,
          error: { code: -32600, message: 'thread not loaded: missing-thread' },
        });
        return;
      }
      line({
        id: message.id,
        result: {
          thread: {
            id: message.params?.threadId,
            turns: [
              {
                id: activeTurn,
                items: historyOnlyFinalMessage
                  ? [
                      {
                        type: 'agentMessage',
                        id: `history-message-${turn}`,
                        text: historyOnlyFinalMessage,
                      },
                    ]
                  : [],
              },
            ],
          },
        },
      });
      return;
    }
    if (message.method === 'model/list') {
      if (process.argv.includes('--invalid-models')) {
        line({ id: message.id, result: { data: [{ model: 'missing-capabilities' }] } });
        return;
      }
      const paginated = process.argv.includes('--model-pages');
      const looping = process.argv.includes('--model-loop');
      line({
        id: message.id,
        result: {
          data: [
            {
              id: 'runtime-id',
              model: 'runtime-model',
              displayName: 'Runtime model',
              supportedReasoningEfforts: [
                { reasoningEffort: paginated && message.params.cursor ? 'max' : 'high' },
                { reasoningEffort: 'ultra' },
              ],
            },
          ],
          nextCursor: looping || (paginated && !message.params.cursor) ? 'next-page' : null,
        },
      });
      return;
    }
    if (message.method === 'thread/list') {
      // The versioned contract (ThreadListResponse): data: Thread[]. A couple
      // of fixture threads so the discovery test can assert parsing + matching.
      line({
        id: message.id,
        result: {
          data: [
            {
              id: 'fixture-thread-1',
              cwd: '/ws/one',
              name: 'first thread',
              preview: 'hello one',
              updatedAt: 1000,
            },
            {
              id: 'fixture-thread-2',
              cwd: '/ws/two',
              preview: 'hello two',
              updatedAt: 2000,
            },
          ],
          nextCursor: null,
          backwardsCursor: null,
        },
      });
      return;
    }
    if (message.method === 'turn/start') {
      turn += 1;
      activeTurn = `turn-${turn}`;
      const text = message.params.input[0].text;
      historyOnlyFinalMessage = text.includes('TRIGGER_HISTORY_ONLY_MESSAGE')
        ? ' The command completed successfully from history.'
        : undefined;
      failHistoryRead = text.includes('TRIGGER_HISTORY_READ_FAILURE');
      line({ id: message.id, result: { turn: { id: activeTurn } } });
      line({
        method: 'turn/started',
        params: { threadId, turn: { id: activeTurn, status: 'inProgress' } },
      });
      if (text.includes('TRIGGER_PROTOCOL')) {
        process.stdout.write('{broken json\n');
        return;
      }
      if (text.includes('TRIGGER_SLOW')) return;
      if (text.includes('TRIGGER_COMMAND_APPROVAL')) {
        pendingApproval = true;
        line({
          id: 900,
          method: 'item/commandExecution/requestApproval',
          params: {
            threadId,
            turnId: activeTurn,
            itemId: `command-${turn}`,
            command: text.includes('TRIGGER_DANGEROUS_APPROVAL') ? 'git reset --hard' : 'npm test',
          },
        });
        return;
      }
      if (text.includes('TRIGGER_NETWORK_APPROVAL')) {
        pendingApproval = true;
        line({
          id: 900,
          method: 'item/commandExecution/requestApproval',
          params: {
            threadId,
            turnId: activeTurn,
            itemId: `command-${turn}`,
            networkApprovalContext: { host: 'example.com' },
          },
        });
        return;
      }
      line({
        method: 'item/started',
        params: { threadId, turnId: activeTurn, item: { type: 'commandExecution' } },
      });
      line({
        method: 'item/agentMessage/delta',
        params: {
          threadId,
          turnId: activeTurn,
          itemId: text.includes('TRIGGER_MISMATCHED_DELTA_ITEM')
            ? `streamed-message-${turn}`
            : `message-${turn}`,
          delta: `Done codex turn ${turn}`,
        },
      });
      if (text.includes('TRIGGER_MISMATCHED_DELTA_ITEM')) {
        line({
          method: 'item/completed',
          params: {
            threadId,
            turnId: activeTurn,
            item: {
              type: 'agentMessage',
              id: `completed-message-${turn}`,
              text: `Done codex turn ${turn}`,
            },
          },
        });
      }
      if (text.includes('TRIGGER_COMPLETED_MESSAGE')) {
        line({
          method: 'item/completed',
          params: {
            threadId,
            turnId: activeTurn,
            item: {
              type: 'agentMessage',
              id: `final-message-${turn}`,
              text: ' The command completed successfully.',
            },
          },
        });
      }
      line({
        method: 'turn/completed',
        params: { threadId, turn: { id: activeTurn, status: 'completed' } },
      });
      return;
    }
    if (message.method === 'turn/interrupt') {
      line({ id: message.id, result: {} });
      line({
        method: 'turn/completed',
        params: { threadId, turn: { id: activeTurn, status: 'interrupted' } },
      });
    }
  });
} else if (argv.includes('TRIGGER_SLOW')) {
  setInterval(() => {}, 1000);
} else if (argv.includes('TRIGGER_FAIL')) {
  process.stderr.write('codex: boom, something broke\n');
  process.exitCode = 1;
} else if (argv.includes('TRIGGER_ERROR_RESULT')) {
  line({ id: '0', msg: { type: 'error', message: 'sandbox denied the requested command' } });
} else {
  line({ id: '0', msg: { type: 'task_started' } });
  line({ id: '0', msg: { type: 'agent_message_delta', delta: 'Looking at the repo. ' } });
  line({ id: '0', msg: { type: 'exec_command_begin', command: ['ls', 'src'] } });
  line({ id: '0', msg: { type: 'exec_command_end', exit_code: 0 } });
  line({ id: '0', msg: { type: 'patch_apply_begin', changes: { 'src/foo.ts': {} } } });
  line({ id: '0', msg: { type: 'task_complete', last_agent_message: 'Done: updated src/foo.ts' } });
}
