import * as readline from 'readline';
import type { ChildProcess } from 'child_process';
import { z } from 'zod';
import { collectStderrTail } from '../../cliAgents/CliAgentDriver';
import {
  buildCliProcessInvocation,
  type SpawnCliProcessOptions,
} from '../../cliAgents/cliInvocation';
import {
  spawnCliProcess,
  terminateProcessTree,
  waitForCliProcessExit,
} from '../../cliAgents/cliProcess';
import { JsonRpcPending, routeJsonRpcLine } from '../../cliAgents/jsonRpcStdio';
import { logDetachedRejection } from '../../util/detachedPromise';

const SessionItemSchema = z
  .object({
    sessionId: z.string().min(1),
    cwd: z.unknown().optional(),
    title: z.unknown().optional(),
    updatedAt: z.unknown().optional(),
  })
  .passthrough();

const SessionListResultSchema = z
  .object({
    sessions: z.array(z.unknown()),
  })
  .passthrough();

export interface DiscoveredAntigravitySession {
  sessionId: string;
  cwd?: string;
  title: string;
  updatedAt?: string;
}

export interface AntigravityDiscoveryOptions {
  executable: string;
  cwd: string;
  argsPrefix?: readonly string[];
  appDataDir?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Discovers Antigravity sessions via a short-lived `agy acp` process
 * (`initialize` -> `session/list`), then disposes without resuming or writing.
 */
export class AntigravityDiscovery {
  private child: ChildProcess | undefined;
  private input: readline.Interface | undefined;
  private readonly pending = new JsonRpcPending();
  private protocolError: string | undefined;
  private disposePromise: Promise<void> | undefined;

  constructor(private readonly options: AntigravityDiscoveryOptions) {}

  async discoverSessions(): Promise<DiscoveredAntigravitySession[]> {
    return this.withServer(async () => {
      const result = await this.request('session/list', {});
      return parseSessions(result);
    });
  }

  private async withServer<T>(operation: () => Promise<T>): Promise<T> {
    this.options.signal?.throwIfAborted();
    const args = [
      ...(this.options.argsPrefix ?? []),
      ...(this.options.appDataDir ? ['--app_data_dir', this.options.appDataDir] : []),
      'acp',
    ];
    const spawnOptions: SpawnCliProcessOptions = {
      executable: this.options.executable,
      args,
      cwd: this.options.cwd,
      stdin: 'pipe',
      cliName: 'antigravity',
    };
    // The PATH refresh is awaited before the child exists, and the abort
    // listener below is not attached yet: an abort that lands in that gap
    // would otherwise be missed and the run would hang until the timeout.
    const invocation = await buildCliProcessInvocation(spawnOptions);
    if (this.options.signal?.aborted) throw new Error('Antigravity discovery disposed.');
    const child = await spawnCliProcess(spawnOptions, invocation);
    this.child = child;
    const stderr = collectStderrTail(child);
    this.input = child.stdout
      ? readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
      : undefined;
    this.input?.on('line', (line) => this.handleLine(line));
    this.watchChildExit(child, stderr);
    const onAbort = (): void => {
      logDetachedRejection(this.dispose(), 'agentMesh: dispose the Antigravity discovery client');
    };
    this.options.signal?.addEventListener('abort', onAbort, { once: true });
    const timeout = this.startTimeout();
    try {
      // An abort between the spawn and the listener above was never delivered to
      // `onAbort`. Checked here, before the first request, the run ends with the
      // same disposed error; `finally` then tears the child down.
      if (this.options.signal?.aborted) throw new Error('Antigravity discovery disposed.');
      await this.request('initialize', { protocolVersion: 1 });
      return await operation();
    } finally {
      this.options.signal?.removeEventListener('abort', onAbort);
      if (timeout) clearTimeout(timeout);
      await this.dispose();
    }
  }

  private watchChildExit(child: ChildProcess, stderr: ReturnType<typeof collectStderrTail>): void {
    logDetachedRejection(
      waitForCliProcessExit(child).then((exit) => {
        if (this.child !== child) return;
        const exited = `Antigravity ACP exited with code ${exit.code ?? '?'} before session/list completed.`;
        const tail = stderr.tail().trim();
        this.protocolError = exit.error
          ? `Antigravity ACP transport failed: ${exit.error.message}`
          : tail
            ? `${exited} stderr: ${tail}`
            : exited;
        this.pending.rejectAll(new Error(this.protocolError));
      }),
      'agentMesh: watch the Antigravity ACP exit',
    );
  }

  private startTimeout(): NodeJS.Timeout | undefined {
    if (!this.options.timeoutMs || this.options.timeoutMs <= 0) return undefined;
    const timeout = setTimeout(() => {
      this.protocolError =
        this.protocolError ?? `Antigravity discovery timed out after ${this.options.timeoutMs}ms.`;
      this.pending.rejectAll(new Error(this.protocolError));
      logDetachedRejection(this.dispose(), 'agentMesh: dispose the Antigravity discovery client');
    }, this.options.timeoutMs);
    timeout.unref?.();
    return timeout;
  }

  private request(method: string, params: object): Promise<unknown> {
    if (this.protocolError) return Promise.reject(new Error(this.protocolError));
    return new Promise((resolve, reject) => {
      const id = this.pending.open(method, resolve, reject);
      this.write({ id, method, params });
    });
  }

  private write(message: object): void {
    if (!this.child?.stdin?.writable) {
      this.protocolError = this.protocolError ?? 'Antigravity ACP stdin is unavailable.';
      return;
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
      if (error) {
        this.protocolError = this.protocolError ?? `Antigravity ACP write failed: ${error.message}`;
      }
    });
  }

  private handleLine(line: string): void {
    routeJsonRpcLine(line, this.pending, {
      onRequest: () => {
        this.protocolError = this.protocolError ?? 'Antigravity ACP sent an unexpected request.';
      },
      onNotification: () => {
        // Notifications are ignored during discovery.
      },
      onProtocolError: (message) => {
        this.protocolError = this.protocolError ?? message;
      },
    });
  }

  async dispose(): Promise<void> {
    if (!this.disposePromise) {
      this.disposePromise = this.performDispose();
    }
    return this.disposePromise;
  }

  private async performDispose(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    this.input?.close();
    this.input = undefined;
    this.pending.rejectAll(new Error('Antigravity discovery disposed.'));
    if (child) await terminateProcessTree(child);
  }
}

function parseSessions(result: unknown): DiscoveredAntigravitySession[] {
  const parsed = SessionListResultSchema.safeParse(result);
  if (!parsed.success) {
    throw new Error('Antigravity ACP session/list returned an unexpected payload.');
  }
  const out: DiscoveredAntigravitySession[] = [];
  for (const raw of parsed.data.sessions) {
    const item = SessionItemSchema.safeParse(raw);
    if (!item.success) continue;
    const s = item.data;
    const cwd = typeof s.cwd === 'string' && s.cwd.trim() ? s.cwd.trim() : undefined;
    const title = typeof s.title === 'string' && s.title.trim() ? s.title.trim() : s.sessionId;
    const updatedAt =
      typeof s.updatedAt === 'string' && s.updatedAt.trim() ? s.updatedAt.trim() : undefined;
    out.push({
      sessionId: s.sessionId,
      ...(cwd ? { cwd } : {}),
      title,
      ...(updatedAt ? { updatedAt } : {}),
    });
  }
  return out;
}
