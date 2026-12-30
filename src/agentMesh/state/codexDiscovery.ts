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
import { codexAppServerArgs } from '../../cliAgents/codexAppServerArgs';
import {
  JsonRpcPending,
  JsonRpcResponseError,
  routeJsonRpcLine,
} from '../../cliAgents/jsonRpcStdio';
import { logDetachedRejection } from '../../util/detachedPromise';

const ThreadReadResultSchema = z.object({
  thread: z.object({ id: z.string() }),
});

const ThreadListResultSchema = z.object({
  next_cursor: z.unknown().optional(),
  nextCursor: z.unknown().optional(),
  cursor: z.unknown().optional(),
  data: z.array(z.unknown()).optional(),
});

const DiscoveredThreadItemSchema = z.object({
  id: z.string(),
  cwd: z.string(),
  name: z.unknown().optional(),
  preview: z.unknown().optional(),
  updatedAt: z.unknown().optional(),
});

/** Discovers live Codex threads through a short-lived app-server using `thread/list` or `thread/read`. This independent path does not block the existing Forge-owned Codex flow. */

export interface DiscoveredThread {
  /** The thread id (UUIDv7) — the resume identity. */
  id: string;
  /** The working directory the thread was started in. */
  cwd: string;
  /** Optional user-facing title. */
  name?: string;
  /** Usually the first user message in the thread. */
  preview?: string;
  /** Unix seconds of last update, when present. */
  updatedAt?: number;
}

export interface CodexDiscoveryOptions {
  /** The resolved `codex` executable (or a fixture for tests). */
  executable: string;
  /** Working directory for the app-server process. */
  cwd: string;
  /** Extra args (tests inject the fixture here, like the owned session). */
  argsPrefix?: readonly string[];
  /** Abort the discovery (bounded by the caller). */
  signal?: AbortSignal;
  /** Hard bound on the whole discovery, in ms. */
  timeoutMs?: number;
}

export interface CodexDiscoveryResult {
  threads: DiscoveredThread[];
}

const modelSchema = z.object({
  id: z.string().min(1),
  model: z.string().min(1),
  displayName: z.string(),
  supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string().min(1) })),
});
export type DiscoveredCodexModel = z.infer<typeof modelSchema>;

/** F-11: a bound on how many `thread/list` pages to follow (avoids an infinite
 * cursor loop on a misbehaving app-server). */
const MAX_PAGES = 50;

/**
 * Discover live Codex threads on the local app-server. Spawns a throwaway
 * app-server, lists its threads, and disposes — it never owns a session.
 */
export class CodexDiscovery {
  private child: ChildProcess | undefined;
  private input: readline.Interface | undefined;
  private readonly pending = new JsonRpcPending();
  private protocolError: string | undefined;

  constructor(private readonly options: CodexDiscoveryOptions) {}

  async discover(): Promise<CodexDiscoveryResult> {
    return this.withServer(() => this.listThreads());
  }

  /** One bounded process supplies models and workspace sessions; no model is run. */
  async discoverTargets(
    kind?: 'new_task' | 'existing_session',
  ): Promise<CodexDiscoveryResult & { models: DiscoveredCodexModel[] }> {
    return this.withServer(async () => {
      if (kind === 'existing_session')
        return { models: [], ...(await this.listThreads(this.options.cwd)) };
      const models: DiscoveredCodexModel[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const result = z
          .object({
            data: z.array(modelSchema),
            nextCursor: z.string().nullable().optional(),
          })
          .parse(await this.request('model/list', { ...(cursor ? { cursor } : {}) }));
        models.push(...result.data);
        cursor = result.nextCursor ?? undefined;
        if (!cursor)
          return {
            models,
            threads: kind === 'new_task' ? [] : (await this.listThreads(this.options.cwd)).threads,
          };
      }
      throw new Error('Codex model discovery exceeded its pagination limit.');
    });
  }

  private async listThreads(cwd?: string): Promise<CodexDiscoveryResult> {
    // F-11: follow the pagination cursor so a matching thread on a later page
    // is not invisible (a no-match/one-match decision would otherwise be
    // wrong). The caller matches by cwd/name in-process.
    const threads: DiscoveredThread[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await this.request('thread/list', {
        ...(cwd ? { cwd } : {}),
        ...(cursor ? { cursor } : {}),
      });
      threads.push(...this.parseThreads(result));
      cursor = this.nextCursor(result);
      if (!cursor) return { threads };
    }
    throw new Error('Codex thread discovery exceeded its pagination limit.');
  }

  /** Check whether a single stored thread id can be read from the app-server. */
  async readThread(threadId: string): Promise<boolean> {
    return this.withServer(async () => {
      try {
        const result = await this.request('thread/read', { threadId });
        if (ThreadReadResultSchema.safeParse(result).success) {
          return true;
        }
        // Only -32600 means the thread is gone; any other answer is unknown.
        throw new Error(`thread/read returned no thread for ${threadId}`);
      } catch (error) {
        if (error instanceof JsonRpcResponseError && error.code === -32600) return false;
        throw error;
      }
    });
  }

  /** Shared app-server lifecycle, handshake, timeout and teardown. */
  private async withServer<T>(operation: () => Promise<T>): Promise<T> {
    this.options.signal?.throwIfAborted();
    const spawnOptions: SpawnCliProcessOptions = {
      executable: this.options.executable,
      args: codexAppServerArgs({
        executable: this.options.executable,
        ...(this.options.argsPrefix ? { argsPrefix: this.options.argsPrefix } : {}),
      }),
      cwd: this.options.cwd,
      stdin: 'pipe',
    };
    // The PATH refresh is awaited before the child exists, and the abort
    // listener below is not attached yet: an abort in that gap would be missed.
    const invocation = await buildCliProcessInvocation(spawnOptions);
    if (this.options.signal?.aborted) throw new Error('Codex discovery disposed.');
    const child = await spawnCliProcess(spawnOptions, invocation);
    this.child = child;
    // Keep the tail: an app-server that dies on its own usually says why on
    // stderr, and that line is the only record of a failure the agent will see.
    const stderr = collectStderrTail(child);
    this.input = child.stdout
      ? readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
      : undefined;
    this.input?.on('line', (line) => this.handleLine(line));
    logDetachedRejection(
      waitForCliProcessExit(child).then((exit) => {
        if (this.child !== child) return;
        const exited = `Codex app-server exited with code ${exit.code ?? '?'} before thread/list completed.`;
        // The reason lives in the child's stderr, which nothing else reports: without
        // it the agent is told only that something exited, and cannot tell a bad
        // config from a missing binary.
        const tail = stderr.tail().trim();
        this.protocolError = exit.error
          ? `Codex app-server transport failed: ${exit.error.message}`
          : tail
            ? `${exited} stderr: ${tail}`
            : exited;
        this.pending.rejectAll(new Error(this.protocolError));
      }),
      'agentMesh: watch the Codex app-server exit',
    );
    const onAbort = (): void => {
      logDetachedRejection(this.dispose(), 'agentMesh: dispose the Codex discovery client');
    };
    this.options.signal?.addEventListener('abort', onAbort, { once: true });
    // F-11: a hard bound on the whole request. Without it a hung app-server
    // (a response that never arrives) leaves the operation awaiting forever, so
    // its `finally` never runs and the throwaway process leaks. The timer
    // disposes the process and rejects any in-flight request.
    let timeout: NodeJS.Timeout | undefined;
    if (this.options.timeoutMs && this.options.timeoutMs > 0) {
      timeout = setTimeout(() => {
        this.protocolError =
          this.protocolError ?? `Codex discovery timed out after ${this.options.timeoutMs}ms.`;
        this.pending.rejectAll(new Error(this.protocolError));
        logDetachedRejection(this.dispose(), 'agentMesh: dispose the Codex discovery client');
      }, this.options.timeoutMs);
      timeout.unref?.();
    }
    try {
      // An abort between the spawn and the listener above was never delivered to
      // `onAbort`. Checked here, before the first request, the run ends with the
      // same disposed error; `finally` then tears the child down.
      if (this.options.signal?.aborted) throw new Error('Codex discovery disposed.');
      await this.request('initialize', {
        clientInfo: { name: 'forge', title: 'Forge', version: '1' },
        capabilities: null,
      });
      this.notify('initialized');
      return await operation();
    } finally {
      this.options.signal?.removeEventListener('abort', onAbort);
      if (timeout) clearTimeout(timeout);
      await this.dispose();
    }
  }

  /** The next-page cursor from a `thread/list` response, when present. */
  private nextCursor(result: unknown): string | undefined {
    const parsed = ThreadListResultSchema.safeParse(result);
    if (!parsed.success) return undefined;
    const next = parsed.data.next_cursor ?? parsed.data.nextCursor ?? parsed.data.cursor;
    return typeof next === 'string' && next ? next : undefined;
  }

  private parseThreads(result: unknown): DiscoveredThread[] {
    const parsed = ThreadListResultSchema.safeParse(result);
    const data = parsed.success ? parsed.data.data : undefined;
    if (!data) return [];
    const out: DiscoveredThread[] = [];
    for (const raw of data) {
      const item = DiscoveredThreadItemSchema.safeParse(raw);
      if (!item.success) continue;
      const t = item.data;
      out.push({
        id: t.id,
        cwd: t.cwd,
        ...(typeof t.name === 'string' ? { name: t.name } : {}),
        ...(typeof t.preview === 'string' ? { preview: t.preview } : {}),
        ...(typeof t.updatedAt === 'number' ? { updatedAt: t.updatedAt } : {}),
      });
    }
    return out;
  }

  private request(method: string, params: object): Promise<unknown> {
    if (this.protocolError) return Promise.reject(new Error(this.protocolError));
    return new Promise((resolve, reject) => {
      const id = this.pending.open(method, resolve, reject);
      this.write({ id, method, params });
    });
  }

  private notify(method: string): void {
    this.write({ method });
  }

  private write(message: object): void {
    if (!this.child?.stdin?.writable) {
      this.protocolError = this.protocolError ?? 'Codex app-server stdin is unavailable.';
      return;
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
      if (error)
        this.protocolError =
          this.protocolError ?? `Codex app-server write failed: ${error.message}`;
    });
  }

  private handleLine(line: string): void {
    routeJsonRpcLine(line, this.pending, {
      onRequest: () => {
        // Discovery answers no server requests; a request is a protocol surprise.
        this.protocolError = this.protocolError ?? 'Codex app-server sent an unexpected request.';
      },
      onNotification: () => {
        // Notifications are not part of the thread/list contract; ignore.
      },
      onProtocolError: (message) => {
        this.protocolError = this.protocolError ?? message;
      },
    });
  }

  async dispose(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    this.input?.close();
    this.input = undefined;
    this.pending.rejectAll(new Error('Codex discovery disposed.'));
    if (child) await terminateProcessTree(child);
  }
}

export interface ThreadMatchQuery {
  /** Match threads started in this working directory (case-insensitive). */
  cwd?: string;
  /** Match a user-facing title (case-insensitive, substring). */
  name?: string;
}

/**
 * Resolve a discovered-thread list to a single thread (acceptance criterion #1:
 * no match, one match, multiple matches). A match is by `cwd` (when given) and
 * `name` (when given); with neither, every thread is a candidate. Returns the
 * one thread on an unambiguous match, or the candidate list when ambiguous.
 */
export function matchThread(
  threads: DiscoveredThread[],
  query: ThreadMatchQuery,
): { thread: DiscoveredThread } | { ambiguous: DiscoveredThread[] } | { none: true } {
  const byCwd = query.cwd ? query.cwd.trim().toLowerCase() : undefined;
  const byName = query.name ? query.name.trim().toLowerCase() : undefined;
  const candidates = threads.filter((t) => {
    if (byCwd && t.cwd.toLowerCase() !== byCwd) return false;
    if (byName && !(t.name ?? '').toLowerCase().includes(byName)) return false;
    return true;
  });
  if (candidates.length === 0) return { none: true };
  if (candidates.length === 1) return { thread: candidates[0] };
  return { ambiguous: candidates };
}
