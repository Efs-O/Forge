import { spawn, type ChildProcess } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { parseJson, parseJsonValue } from '../../util/jsonInput';
import { resolveGitBash } from '../../tools/execProgramResolver';

const WAIT_MS = 270_000;
const NEXT_STEP = 'Next: forge_ask target:"forge" once, which links this session to a Forge chat.';
const toolText = (text: string) => ({ content: [{ type: 'text' as const, text }] });
const targetSchema = z.enum(['forge', 'claude', 'codex', 'copilot', 'antigravity']);
const askSchema = {
  target: targetSchema,
  message: z.string().min(1).max(16_000),
  chat: z.string().min(1).optional(),
};
const checkSchema = { exchange_id: z.string().min(1).optional() };

/** What `forge.sh exchange` prints on a zero exit: the exchange's state. Written
 *  by another process, so it is checked rather than cast. */
const exchangeStateSchema = z.object({
  state: z.string(),
  detail: z.string().optional(),
  failureState: z.string().optional(),
  hasVerdict: z.boolean().optional(),
  verdictGone: z.boolean().optional(),
});
type ExchangeState = z.infer<typeof exchangeStateSchema>;
/** The one field of a `forge_ask` reply worth reading when that reply is JSON. */
const exchangeIdSchema = z.object({ exchangeId: z.string().optional() }).passthrough();

export interface CallerIdentity {
  kind: 'claude' | 'codex';
  sessionId: string;
  missing: string;
}

/** What one `forge.sh` run costs: the exit code and the two streams. */
type BusResult = { code: number; stdout: string; stderr: string };

/** How to start one `forge.sh` child: where it runs, whose session it carries,
 *  and the set that keeps it reachable so the server can still kill it. */
type BusRunOptions = {
  env: NodeJS.ProcessEnv;
  cwd: string;
  children: Set<ChildProcess>;
  spawnChild: typeof spawn;
  busScriptPath: string;
};

export function callerIdentity(env: NodeJS.ProcessEnv, meta: unknown): CallerIdentity | undefined {
  const claude = env['CLAUDE_CODE_SESSION_ID'];
  if (claude) return { kind: 'claude', sessionId: claude, missing: 'CLAUDE_CODE_SESSION_ID' };
  const record = typeof meta === 'object' && meta !== null ? (meta as Record<string, unknown>) : {};
  const codexTurn = record['x-codex-turn-metadata'];
  const codex =
    typeof codexTurn === 'object' && codexTurn !== null
      ? (codexTurn as Record<string, unknown>)['session_id']
      : undefined;
  if (typeof codex === 'string' && codex.length > 0)
    return { kind: 'codex', sessionId: codex, missing: 'x-codex-turn-metadata.session_id' };
  return undefined;
}

/**
 * Run one `forge.sh` subcommand for a caller, carrying that caller's session id
 * in the environment so the bus knows who is asking.
 *
 * The child is added to `children` the moment it exists and removed in
 * `cleanup`, which both exits call — so a server that closes mid-run still
 * kills it, and a run that ends leaves nothing behind. The abort listener is
 * added with `{ once: true }` and removed by the same `cleanup`: a long wait
 * that ends normally must not leave a listener on the caller's signal.
 */
function runForgeBusScript(
  options: BusRunOptions,
  args: string[],
  identity: CallerIdentity,
  signal: AbortSignal,
  stdin = '',
): Promise<BusResult> {
  return new Promise<BusResult>((resolve, reject) => {
    const bash = process.platform === 'win32' ? resolveGitBash() : 'bash';
    const child = options.spawnChild(bash, [options.busScriptPath, ...args], {
      cwd: options.cwd,
      env: {
        ...options.env,
        [identity.kind === 'claude' ? 'CLAUDE_CODE_SESSION_ID' : 'CODEX_SESSION_ID']:
          identity.sessionId,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    options.children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (text: string) => {
      stdout += text;
    });
    child.stderr?.setEncoding('utf8').on('data', (text: string) => {
      stderr += text;
    });
    const abort = () => {
      child.kill();
    };
    const cleanup = () => {
      options.children.delete(child);
      signal.removeEventListener('abort', abort);
    };
    signal.addEventListener('abort', abort, { once: true });
    child.once('error', (error) => {
      cleanup();
      reject(error);
    });
    child.once('close', (code) => {
      cleanup();
      resolve({ code: code ?? 1, stdout: stdout.trimEnd(), stderr: stderr.trim() });
    });
    child.stdin?.end(stdin);
  });
}

/** Wait out a poll interval, and give up the moment the caller's signal
 *  aborts: the timer is cleared and the wait rejects, so a stopped `forge_ask`
 *  does not sit there for its full interval. */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new Error('cancelled'));
      },
      { once: true },
    );
  });
}

/** A settled exchange, as the tool reports it: the answer when one is still
 *  retained, the failure when there is, and the honest sentence when the
 *  answer is gone. */
async function finishExchange(
  run: (args: string[], identity: CallerIdentity, signal: AbortSignal) => Promise<BusResult>,
  id: string,
  parsed: ExchangeState,
  identity: CallerIdentity,
  signal: AbortSignal,
  earlierNotices = '',
): Promise<ReturnType<typeof toolText>> {
  if (parsed.state === 'running') return toolText(stillRunningText(id));
  const failure =
    parsed.state === 'failed'
      ? `Failed: ${parsed.failureState ?? 'failed'} — ${parsed.detail ?? 'exchange failed'}`
      : undefined;
  if (failure && !parsed.hasVerdict) return toolText(failure);
  if (parsed.verdictGone)
    // The answer is no longer retained — its recipient acknowledged it, or
    // the maintenance sweep pruned it unread past 24 h — so there is no copy
    // left to fetch. Say that, instead of reading a file that is gone and
    // returning the read's own refusal as the result.
    return toolText(
      `Completed (exchange ${id}): its answer is no longer retained (already acknowledged, or expired unread after 24 h).${waitingFooter(
        earlierNotices,
      )}`,
    );
  const verdict = await run(['read-verdict', identity.kind, id], identity, signal);
  if (verdict.code !== 0)
    return toolText(failure ?? resultText(verdict) ?? verdict.stdout ?? verdict.stderr);
  await run(['ack-verdict', identity.kind, id], identity, signal);
  return toolText(
    failure
      ? `${failure}\n\n${verdict.stdout}`
      : `${verdict.stdout}${waitingFooter(earlierNotices)}`,
  );
}

/** Ask `forge.sh exchange` for one id's state and report it. */
async function checkExchange(
  run: (args: string[], identity: CallerIdentity, signal: AbortSignal) => Promise<BusResult>,
  id: string,
  identity: CallerIdentity,
  signal: AbortSignal,
  earlierNotices = '',
): Promise<ReturnType<typeof toolText>> {
  const state = await run(['exchange', identity.kind, id], identity, signal);
  if (state.code !== 0) return toolText(resultText(state) ?? state.stdout ?? state.stderr);
  return finishExchange(
    run,
    id,
    exchangeStateSchema.parse(parseJsonValue(state.stdout)),
    identity,
    signal,
    [earlierNotices, state.stderr].filter(Boolean).join('\n'),
  );
}

/**
 * `forge_ask`: send the message, then poll until the exchange settles or the
 * wait runs out. The send itself is one `forge.sh` child; every poll is
 * another, and each gets the caller's signal so an interrupted tool call kills
 * whichever one is running.
 */
async function askThroughTheBus(
  parts: {
    env: NodeJS.ProcessEnv;
    run: (
      args: string[],
      identity: CallerIdentity,
      signal: AbortSignal,
      stdin?: string,
    ) => Promise<BusResult>;
    sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  },
  target: string,
  message: string,
  chat: string | undefined,
  meta: unknown,
  signal: AbortSignal,
): Promise<ReturnType<typeof toolText>> {
  const identity = callerIdentity(parts.env, meta);
  if (!identity)
    return toolText(
      'Forge mesh refused the call: no caller session identity. Missing CLAUDE_CODE_SESSION_ID or x-codex-turn-metadata.session_id.',
    );
  if (chat && target !== 'forge') return toolText('chat applies to target forge only');
  const args =
    target === 'forge'
      ? ['say', identity.kind, '--collect', ...(chat ? ['--to', chat] : [])]
      : ['send', identity.kind, target, '--collect'];
  const controller = new AbortController();
  signal.addEventListener('abort', () => controller.abort(), { once: true });
  const pending = parts.run(args, identity, controller.signal, message);
  const first = await pending;
  const result = resultText(first);
  if (result !== undefined) return toolText(result);
  const id = extractExchangeId(first.stdout);
  if (!id) return toolText(first.stdout || first.stderr || 'Forge did not return an exchange id.');
  const deadline = Date.now() + WAIT_MS;
  const notices = [first.stderr];
  while (Date.now() < deadline) {
    if (signal.aborted)
      return toolText(
        `${stillRunningText(id)}${waitingFooter(notices.filter(Boolean).join('\n'))}`,
      );
    try {
      await parts.sleep(2_000, signal);
    } catch {
      return toolText(
        `${stillRunningText(id)}${waitingFooter(notices.filter(Boolean).join('\n'))}`,
      );
    }
    const state = await parts.run(['exchange', identity.kind, id], identity, signal);
    if (state.code !== 0) return toolText(resultText(state) ?? state.stdout ?? state.stderr);
    if (state.stderr) notices.push(state.stderr);
    const parsed = exchangeStateSchema.parse(parseJsonValue(state.stdout));
    if (parsed.state === 'running') continue;
    return finishExchange(
      parts.run,
      id,
      parsed,
      identity,
      signal,
      notices.filter(Boolean).join('\n'),
    );
  }
  return toolText(`${stillRunningText(id)}${waitingFooter(notices.filter(Boolean).join('\n'))}`);
}

/**
 * The `forge-mesh` MCP server: two tools that talk to Forge through
 * `forge.sh`. The child-process runner, the poll wait and the two tool bodies
 * are separate functions; this is the composition point that binds them and
 * registers the tools.
 */
export function createForgeMeshServer(
  options: {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    spawnChild?: typeof spawn;
    busScriptPath?: string;
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  } = {},
): { server: McpServer; close: () => void } {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const children = new Set<ChildProcess>();
  const close = () => {
    for (const child of children) child.kill();
    children.clear();
  };
  const server = new McpServer({ name: 'forge-mesh', version: '1.0.0' });
  const runOptions: BusRunOptions = {
    env,
    cwd,
    children,
    spawnChild: options.spawnChild ?? spawn,
    busScriptPath:
      options.busScriptPath ?? path.join(os.homedir(), '.forge', 'agent-bus', 'forge.sh'),
  };
  const run = (
    args: string[],
    identity: CallerIdentity,
    signal: AbortSignal,
    stdin = '',
  ): Promise<BusResult> => runForgeBusScript(runOptions, args, identity, signal, stdin);
  const sleep = options.sleep ?? abortableSleep;

  server.tool(
    'forge_ask',
    'Ask Forge or another linked agent. If the Forge chat has no session with that agent yet, one is started.',
    askSchema,
    async ({ target, message, chat }, extra) =>
      askThroughTheBus({ env, run, sleep }, target, message, chat, extra._meta, extra.signal),
  );
  server.tool(
    'forge_check',
    'Check an exchange id or, without one, the status of this session’s linked Forge chat. Use forge.sh for supervisor actions such as lanes, steer, stop, send-file, notify, remote-* and reload.',
    checkSchema,
    async ({ exchange_id }, extra) => {
      const identity = callerIdentity(env, extra._meta);
      if (!identity)
        return toolText(
          'Forge mesh refused the call: no caller session identity. Missing CLAUDE_CODE_SESSION_ID or x-codex-turn-metadata.session_id.',
        );
      if (exchange_id) return checkExchange(run, exchange_id, identity, extra.signal);
      const result = await run(['status', identity.kind], identity, extra.signal);
      return toolText(resultText(result) ?? result.stdout + waitingFooter(result.stderr));
    },
  );
  return { server, close };
}

function extractExchangeId(text: string): string | undefined {
  const json = parseJson(text);
  if (json.ok) {
    const body = exchangeIdSchema.safeParse(json.value);
    if (body.success && body.data.exchangeId !== undefined) return body.data.exchangeId;
  }
  // Error and text responses are not JSON: the reply line names the id instead.
  return /exchange\s+([A-Za-z0-9_-]+)/u.exec(text)?.[1];
}
export function waitingFooter(stderr: string): string {
  const notices = stderr.split(/\r?\n/u).filter(Boolean);
  return notices.length ? `\n\nWaiting for you:\n${notices.join('\n')}` : '';
}
export function resultText(result: {
  code: number;
  stdout: string;
  stderr: string;
}): string | undefined {
  if (result.code === 0) return undefined;
  const refusal = result.stderr
    .replace(/\n?forge\.sh: Forge's endpoint did not accept it \(see above\)\.?/u, '')
    .trim();
  if (refusal.includes('You are not linked to a Forge chat; message Forge with say first.'))
    return `${refusal}\n${NEXT_STEP}`;
  return refusal || result.stdout || 'forge.sh failed without an error message.';
}

export function stillRunningText(exchangeId: string): string {
  return `Still running (exchange ${exchangeId}). Call forge_check with this id.`;
}

/** This file also runs as a standalone node script: the MCP bundle is built
 * without a `vscode` module, so `logDetachedRejection` (host logger) cannot be
 * imported here. A rejection is written to stderr instead, which whoever started
 * this server reads; `.catch(...)` is the lint rule's own handled form. */
function reportFailure(what: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[forge-mesh-mcp] ${what} failed: ${message}\n`);
}

async function main(): Promise<void> {
  const { server, close } = createForgeMeshServer();
  const transport = new StdioServerTransport();
  const shutdown = () => {
    close();
    server.close().catch((error: unknown) => reportFailure('server.close', error));
  };
  transport.onclose = shutdown;
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  process.stdin.once('end', shutdown);
  await server.connect(transport);
}

if (process.argv[1]?.endsWith('forge-mesh-mcp.mjs')) {
  main().catch((error: unknown) => {
    reportFailure('main', error);
    // The old `void main()` let the rejection kill the process with exit code 1;
    // reporting and exiting 1 keeps that, instead of leaving a server with no
    // transport running on.
    process.exit(1);
  });
}
