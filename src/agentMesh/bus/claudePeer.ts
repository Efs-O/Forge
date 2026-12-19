import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { z } from 'zod';
import { parseJson, parseJsonValue } from '../../util/jsonInput';
import { errorCode } from '../../util/errorCode';

/**
 * Reaching a running Claude Code session through its own peer pipe
 * (docs/plans/AGENT_MESSAGING_PLAN.md). Claude Code (2.1.273) registers every
 * session in `~/.claude/sessions/<pid>.json` and listens on a named pipe; a
 * message written there is shown in that session's chat, mid-turn, with no
 * watcher. Both the registry and the wire format are undocumented, so this file
 * only reads the registry, parses it tolerantly, refuses any protocol but 1,
 * and reports every failure instead of falling back.
 */

const PEER_PROTOCOL = 1;
const SEND_TIMEOUT_MS = 5_000;
const TAG = 'cross-session-message';

const RegistryEntrySchema = z
  .object({
    pid: z.number().int().positive(),
    sessionId: z.string().optional(),
    name: z.string().optional(),
    cwd: z.string().optional(),
    status: z.string().optional(),
    kind: z.string().optional(),
    entrypoint: z.string().optional(),
    messagingSocketPath: z.string().optional(),
    peerProtocol: z.number().optional(),
    startedAt: z.number().optional(),
  })
  .passthrough();

/**
 * What Claude Code writes in `<pid>.<hash>.key`: the 32-hex token the auth line
 * has to carry. Undocumented and written by another process, so it is validated
 * rather than cast — a file that parses as JSON but holds no token of that shape
 * is refused exactly like the hand-checked one is today, and never reaches the
 * pipe as an auth line built from `undefined`.
 */
const PeerKeySchema = z.object({ peerToken: z.string().regex(/^[0-9a-f]{32}$/u) });

export interface ClaudeSession {
  pid: number;
  /** The conversation id: stable across a resume, which gets a new pid. */
  sessionId?: string | undefined;
  name: string;
  cwd: string;
  status: string;
  /** Launched by a program (Agent SDK), not a person: never picked by default. */
  sdk: boolean;
  pipe: string | undefined;
  peerProtocol: number | undefined;
  startedAt: number | undefined;
}

/** The registry folder for one home. Exported so a caller that checks a path
 *  from a test home (or any injected home) reads the same folder this module
 *  reads by default, instead of computing a second copy of the layout. */
export function claudeSessionsDir(home: string = os.homedir()): string {
  return path.join(home, '.claude', 'sessions');
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return errorCode(err) === 'EPERM';
  }
}

/** Live interactive sessions from the registry. A dead pid's file is skipped,
 *  never deleted: the registry belongs to Claude Code. */
export function readClaudeSessions(
  dir: string = claudeSessionsDir(),
  isAlive: (pid: number) => boolean = pidAlive,
): ClaudeSession[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const sessions: ClaudeSession[] = [];
  for (const file of names) {
    if (!/^\d+\.json$/.test(file)) continue;
    const fileAt = path.join(dir, file);
    let raw: string;
    try {
      raw = fs.readFileSync(fileAt, 'utf8');
    } catch {
      continue; // Gone between readdir and read; the next call sees the folder again.
    }
    const json = parseJson(raw);
    if (!json.ok) continue; // Half-written by Claude Code; the next call sees the whole file.
    const parsed = RegistryEntrySchema.safeParse(json.value);
    if (!parsed.success) continue;
    const e = parsed.data;
    if (e.kind !== undefined && e.kind !== 'interactive') continue;
    if (!isAlive(e.pid)) continue;
    sessions.push({
      pid: e.pid,
      sessionId: e.sessionId,
      name: e.name ?? `pid-${e.pid}`,
      cwd: e.cwd ?? '',
      status: e.status ?? 'unknown',
      sdk: (e.entrypoint ?? '').startsWith('sdk'),
      pipe: e.messagingSocketPath,
      peerProtocol: e.peerProtocol,
      startedAt: e.startedAt,
    });
  }
  return sessions.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
}

/** Is this Claude session live right now: a pid in the registry still holds it?
 *  Every caller that wants to reach a session by id asks this first — the linked
 *  session before its panel or peer pipe is used, and the reply path before it
 *  promises a sender an answer. The answer lives here, beside the registry it
 *  reads, instead of in one caller's `isLive`. */
export function claudeSessionIsLive(sessionId: string): boolean {
  return readClaudeSessions().some((session) => session.sessionId === sessionId);
}

/** Does this machine have a transcript for this session at all? Claude Code
 *  writes `<home>/.claude/projects/<cwd>/<sessionId>.jsonl` for every session it
 *  runs, so no transcript means this machine never ran it: the id came from a
 *  session on another machine (a chat opened by `forge.sh say --new` from a
 *  desktop Claude session over WinRM), where neither opening its panel nor
 *  resuming it headlessly can work. False when the `projects` folder is missing
 *  — Claude Code has never run under this home. */
export function claudeTranscriptExists(sessionId: string, home: string = os.homedir()): boolean {
  // A session id is a UUID; anything with a separator or a dot in it is refused
  // rather than joined into a path that could point outside `projects`.
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(sessionId)) return false;
  const projects = path.join(home, '.claude', 'projects');
  let folders: string[];
  try {
    folders = fs.readdirSync(projects);
  } catch {
    return false; // no `projects` folder at all
  }
  const file = `${sessionId}.jsonl`;
  // The session's folder is named after its working directory, which the id
  // does not tell us, so every folder gets the one cheap existence check.
  return folders.some((folder) => fs.existsSync(path.join(projects, folder, file)));
}

/** Claude Code names the key file after the SHA-256 of the pipe path, which it
 *  lower-cases on Windows (pipe names are case-insensitive there). */
export function peerKeyFile(dir: string, pid: number, pipe: string): string {
  const canonical = process.platform === 'win32' ? pipe.toLowerCase() : pipe;
  const hash = crypto.createHash('sha256').update(canonical).digest('hex');
  return path.join(dir, `${pid}.${hash}.key`);
}

function readPeerToken(dir: string, session: ClaudeSession, pipe: string): string {
  const file = peerKeyFile(dir, session.pid, pipe);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(
      `\`${session.name}\` publishes no message key (${errorCode(err) ?? 'unreadable'}). ` +
        'Its Claude Code may be too old or too new for Forge.',
    );
  }
  // A key file that is not JSON at all still throws the parser's own error, as
  // it did before the schema: `sendPeerMessage` rejects either way, and the
  // caller already reports that as "this session's key is unreadable".
  const parsed = PeerKeySchema.safeParse(parseJsonValue(raw));
  if (!parsed.success) {
    throw new Error(`\`${session.name}\`'s message key has an unexpected shape.`);
  }
  return parsed.data.peerToken;
}

/** Keep the body from closing the envelope early. */
function envelope(fromName: string, text: string): string {
  const name = fromName.replace(/["<>]/g, '');
  const body = text.replace(new RegExp(`<(/?)${TAG}`, 'gi'), `<$1${TAG}-quoted`);
  return `<${TAG} from-name="${name}">\n${body}\n</${TAG}>`;
}

/**
 * Write one message into a session's pipe: an auth line, then one JSON line.
 * Resolves once the pipe closes cleanly. The receiver sends no receipt, so a
 * message it holds for approval (a bypass session without
 * `crossSessionInbound: accept`) also resolves; the caller's wait reports it.
 */
export async function sendPeerMessage(
  session: ClaudeSession,
  fromName: string,
  text: string,
  dir: string = claudeSessionsDir(),
  timeoutMs: number = SEND_TIMEOUT_MS,
): Promise<void> {
  const pipe = session.pipe;
  if (!pipe)
    throw new Error(`\`${session.name}\` has no message pipe (messaging is off in that session).`);
  if (session.peerProtocol !== PEER_PROTOCOL) {
    throw new Error(
      `\`${session.name}\` speaks peer protocol ${session.peerProtocol ?? 'none'}; Forge speaks ${PEER_PROTOCOL}. ` +
        'Update Forge or Claude Code so their peer protocol versions match.',
    );
  }
  const token = readPeerToken(dir, session, pipe);
  const frame = {
    msgV: 1,
    msg_id: crypto.randomUUID(),
    type: 'user',
    message: { role: 'user', content: envelope(fromName, text) },
    priority: 'next',
  };
  const payload = `${JSON.stringify({ type: 'auth', token })}\n${JSON.stringify(frame)}\n`;
  await new Promise<void>((resolve, reject) => {
    const socket = net.createConnection(pipe);
    const fail = (why: string): void => {
      clearTimeout(timer);
      socket.destroy();
      reject(new Error(`Could not write to \`${session.name}\`'s message pipe: ${why}`));
    };
    const timer = setTimeout(() => fail(`no close within ${timeoutMs} ms`), timeoutMs);
    socket.on('connect', () => socket.end(payload));
    socket.on('error', (err) => fail(err.message));
    socket.on('close', (hadError) => {
      clearTimeout(timer);
      if (!hadError) resolve();
    });
    socket.resume();
  });
}
