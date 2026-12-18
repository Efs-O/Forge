import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { acquireLock, LockTimeoutError, releaseLock } from '../state/lock';
import { getHostIdentity, type HostLivenessDeps } from '../state/hostIdentity';
import { readTolerantNdjson } from '../../util/ndjsonTolerantRead';
import { gitRoots } from '../../util/workFolderValidation';
import { canonicalPath } from '../../tools/gitDiscovery';
import { parseJson } from '../../util/jsonInput';
import { getLogger } from '../../util/logger';
import { describeError } from '../../util/describeError';
import { errorCode } from '../../util/errorCode';

const log = getLogger();

type AgentBoardKind = 'start' | 'post' | 'close';
export interface AgentBoardEvent {
  seq: number;
  eventId: string;
  ts: number;
  board: string;
  threadId: string;
  from: { kind: 'forge_chat' | 'cli_agent' | 'owner' | 'system'; id: string; name: string };
  kind: AgentBoardKind;
  title?: string;
  body?: string;
  to?: string;
}
export interface AgentBoardThread {
  id: string;
  title: string;
  state: 'open' | 'closed';
  events: AgentBoardEvent[];
  lastActivity: number;
}

const EventSchema = z
  .object({
    seq: z.number(),
    eventId: z.string(),
    ts: z.number(),
    board: z.string(),
    threadId: z.string(),
    from: z
      .object({
        kind: z.enum(['forge_chat', 'cli_agent', 'owner', 'system']),
        id: z.string(),
        name: z.string(),
      })
      .passthrough(),
    kind: z.enum(['start', 'post', 'close']),
    title: z.string().optional(),
    body: z.string().optional(),
    to: z.string().optional(),
  })
  .passthrough();
/** One line of `board.ndjson`. A torn or unreadable row is dropped, as the tolerant reader promises, but said. */
function parseEvent(line: string, file: string): AgentBoardEvent | undefined {
  const json = parseJson(line);
  if (!json.ok) {
    log.warn(`[agentBoard] malformed line in ${file} ignored: ${describeError(json.error)}`);
    return undefined;
  }
  const parsed = EventSchema.safeParse(json.value);
  if (!parsed.success) {
    log.warn(`[agentBoard] line in ${file} is not a board event and was ignored`);
    return undefined;
  }
  const { title, body, to, ...rest } = parsed.data;
  return {
    ...rest,
    ...(title !== undefined ? { title } : {}),
    ...(body !== undefined ? { body } : {}),
    ...(to !== undefined ? { to } : {}),
  };
}

// serialising chain: board writes run one at a time per host, whatever chat posts.
let queue: Promise<unknown> = Promise.resolve();
const caches = new Map<string, { mtimeMs: number; size: number; events: AgentBoardEvent[] }>();
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const result = queue.then(task, task);
  queue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export interface AgentBoardStoreOptions extends HostLivenessDeps {
  root?: string;
  board: string;
  now?: () => number;
  lockTimeoutMs?: number;
  sizeWarningBytes?: number;
}

export type AgentBoardAppendDecision =
  | { ok: false; error: string }
  | {
      ok: true;
      input: Omit<AgentBoardEvent, 'seq' | 'eventId' | 'ts' | 'board'> & { ts?: number };
    };

/** Durable board event store. Reads are stat-cached; appends serialize in-process and across hosts. */
export class AgentBoardStore {
  readonly logPath: string;
  readonly lockPath: string;
  readonly board: string;
  readonly sizeWarningBytes: number | undefined;
  constructor(private readonly options: AgentBoardStoreOptions) {
    this.board = options.board;
    this.sizeWarningBytes = options.sizeWarningBytes ?? 32 * 1024 * 1024;
    const root = options.root ?? path.join(os.homedir(), '.forge', 'agent-bus');
    this.logPath = path.join(root, 'board.ndjson');
    this.lockPath = path.join(root, 'board.lock');
  }

  readEvents(): AgentBoardEvent[] {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.logPath);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        caches.delete(this.logPath);
        return [];
      }
      throw error;
    }
    const cached = caches.get(this.logPath);
    if (cached?.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.events;
    const events = readTolerantNdjson(
      this.logPath,
      (line) => parseEvent(line, this.logPath),
      (event) => event.eventId,
    );
    caches.set(this.logPath, { mtimeMs: stat.mtimeMs, size: stat.size, events });
    return events;
  }

  fileSizeBytes(): number {
    try {
      return fs.statSync(this.logPath).size;
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return 0;
      throw error;
    }
  }

  readThreads(): AgentBoardThread[] {
    const threads = new Map<string, AgentBoardThread>();
    for (const event of this.readEvents()) {
      if (event.board !== this.options.board) continue;
      let thread = threads.get(event.threadId);
      if (!thread) {
        thread = {
          id: event.threadId,
          title: event.title ?? '',
          state: 'open',
          events: [],
          lastActivity: event.ts,
        };
        threads.set(event.threadId, thread);
      }
      thread.events.push(event);
      thread.lastActivity = event.ts;
      if (event.kind === 'close') thread.state = 'closed';
    }
    return [...threads.values()].sort((a, b) => b.lastActivity - a.lastActivity);
  }

  readThread(threadId: string): AgentBoardThread | undefined {
    return this.readThreads().find((thread) => thread.id === threadId);
  }

  append(
    input: Omit<AgentBoardEvent, 'seq' | 'eventId' | 'ts' | 'board'> & { ts?: number },
  ): Promise<AgentBoardEvent> {
    return this.appendChecked(() => ({ ok: true, input })).then((result) => {
      if (!result.ok) throw new Error(result.error);
      return result.event;
    });
  }

  now(): number {
    return (this.options.now ?? Date.now)();
  }

  appendChecked(
    decide: (events: AgentBoardEvent[]) => AgentBoardAppendDecision,
  ): Promise<{ ok: false; error: string } | { ok: true; event: AgentBoardEvent }> {
    return enqueue(async () => {
      const holder = getHostIdentity(this.options);
      try {
        acquireLock(
          this.lockPath,
          holder,
          this.options,
          Date.now() + (this.options.lockTimeoutMs ?? 5_000),
        );
      } catch (error) {
        if (error instanceof LockTimeoutError) throw new Error('board is busy; try again');
        throw error;
      }
      try {
        const existing = readTolerantNdjson(
          this.logPath,
          (line) => parseEvent(line, this.logPath),
          (event) => event.eventId,
        );
        const decision = decide(existing);
        if (!decision.ok) return decision;
        const seq = existing.reduce((max, event) => Math.max(max, event.seq), 0) + 1;
        const event: AgentBoardEvent = {
          ...decision.input,
          seq,
          eventId: randomUUID(),
          ts: decision.input.ts ?? this.now(),
          board: this.options.board,
        };
        fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
        if (fs.existsSync(this.logPath)) {
          const bytes = fs.readFileSync(this.logPath);
          if (bytes.length > 0 && bytes[bytes.length - 1] !== 10)
            fs.appendFileSync(this.logPath, '\n');
        }
        fs.appendFileSync(this.logPath, `${JSON.stringify(event)}\n`, 'utf8');
        caches.delete(this.logPath);
        return { ok: true, event };
      } finally {
        releaseLock(this.lockPath, holder);
      }
    });
  }
}

const boardKeys = new Map<string, string>();
/** Canonical repository common-dir identity, shared by worktrees. */
export async function agentBoardKey(root: string): Promise<string> {
  const canonicalRoot = canonicalPath(root);
  const cached = boardKeys.get(canonicalRoot);
  if (cached) return cached;
  const roots = await gitRoots(root);
  const key = canonicalPath(roots?.commonDir ?? root);
  boardKeys.set(canonicalRoot, key);
  return key;
}
