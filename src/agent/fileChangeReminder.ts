/** Reminds once at a tool-round gap when a file read by this chat changes externally; uncertain cases stay silent. */

import * as fs from 'fs';
import * as path from 'path';
import { asRelativePath } from '../util/WorkspacePaths';
import type { ChatMessage } from '../llm/types';
import { isJsonObject } from '../util/jsonInput';
import type { MidTurnDrainResult } from './MidTurnInbox';
import { resolveWorkspacePath } from '../util/WorkspacePaths';
import { realPathOfNearestAncestor } from '../util/realPath';
import { getLogger } from '../util/logger';

const log = getLogger();

/** One tracked read: what the file looked like when this chat read it. */
interface TrackedRead {
  /** The absolute path, as resolved from what the model asked for. */
  absolutePath: string;
  mtimeMs: number;
  size: number;
}

/** conversation id → key → what was read. The Map's insertion order is the
 *  order the paths were first read, which is the order the reminder names them. */
const readsByConversation = new Map<string, Map<string, TrackedRead>>();

/** Enabled unless explicitly false; re-read at each record and drain so settings changes take effect immediately. */
export function fileChangedReminderEnabledFor(
  config: { event_reminders?: { file_changed?: boolean | undefined } | undefined } | undefined,
): boolean {
  return config?.event_reminders?.file_changed !== false;
}

/**
 * Whether to record or drain, read through the caller's getter so the setting
 * still takes effect on the next round with no reload. A getter that throws is
 * an off switch, never a crash inside a tool round: a reminder is the least
 * important thing in the turn.
 */
function reminderEnabled(getEnabled: () => boolean): boolean {
  try {
    return getEnabled() === true;
  } catch {
    return false;
  }
}

/** The same file under two spellings is one entry: `A.ts` written as `a.ts` on
 *  Windows must not read as a change the model did not make. Real-pathed through
 *  the nearest existing ancestor (`realPath.ts`) rather than the file itself, so
 *  a path that has just been DELETED still lands on the key it was stored under
 *  — and a 8.3 spelling like `C:/Users/EFSOOF~1/...` lands on the long one. */
function trackKey(absolutePath: string): string {
  let real = absolutePath;
  try {
    real = realPathOfNearestAncestor(absolutePath);
  } catch {
    // Cannot matter: a path the file system will not inspect (a permission error,
    // a symlink loop) keeps its lexical key, which is the best answer, and the
    // caller is about to fail its stat anyway.
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

/** `(mtimeMs, size)` — the same pair `CheckpointFileIO.ts` and `fileSettle.ts`
 *  compare, and compared here by inequality. `undefined` for anything that is
 *  not a regular file right now. */
function statFile(absolutePath: string): { mtimeMs: number; size: number } | undefined {
  try {
    const stat = fs.statSync(absolutePath);
    if (!stat.isFile()) return undefined;
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return undefined;
  }
}

/** The one path argument form that could throw: a relative path with no
 *  workspace folder open. A path that cannot be resolved is not recorded. */
function resolveOrNull(rawPath: string): string | undefined {
  try {
    return resolveWorkspacePath(rawPath);
  } catch {
    return undefined;
  }
}

/** What `ToolDispatch` reports after a call ran. Structural on purpose: the
 *  dispatch loop has these already, and the reminder must not depend on how a
 *  tool is registered, only on what this call was. */
export interface ToolCallFacts {
  toolName: string;
  /** The registered tool's permission — `'read'` means it cannot write files. */
  permission: string;
  /** True for a tool that declares a `mutation` (any file-writing tool). */
  hasMutation: boolean;
  args: Record<string, unknown>;
  /** The call's own result was a failure, so nothing it claimed to do happened. */
  resultFailed: boolean;
  /** `evaluation.mutationPaths` plus every path the tool reported through
   *  `beforeMutate` during this call: the paths it actually touched. */
  touchedPaths: readonly string[];
}

/**
 * Called once per finished tool call, from `ToolDispatch`, after the result is in
 * hand. A call that never ran (declined, refused by a preflight or a policy) is
 * not reported at all. `getEnabled` is the wiring's live read of the setting.
 */
export function noteToolCall(
  convId: string | undefined,
  call: ToolCallFacts,
  getEnabled: () => boolean,
): void {
  if (!reminderEnabled(getEnabled) || convId === undefined) return;
  // 1. A failed read read nothing: recording a snapshot of a file the model never
  //    saw would blame the next writer for a read that never happened.
  if (call.resultFailed && call.toolName === 'read_file') return;
  // 2. A read: remember how each requested file looks NOW, after the call.
  if (call.toolName === 'read_file') {
    recordReads(convId, call.args);
    return;
  }
  // 3. A file-writing tool: its own paths are the ones it could have changed, so
  //    those are re-stored and nothing else is touched.
  if (call.hasMutation) {
    retrackPaths(convId, call.touchedPaths);
    return;
  }
  // 4. Anything else that is not read-only (`shell`, git, jobs, process tools)
  //    can write files without naming them. Re-stat everything this chat read: a
  //    change an outside actor made DURING that call is then missed, which is the
  //    direction this feature chooses — silence over a reminder that is wrong.
  if (call.permission !== 'read') retrackAll(convId);
  // 5. Any other read-only tool: nothing.
}

/**
 * Current calls use `file_path`; persisted calls may use `path` or a path per `reads` item, so all forms are read here.
 */
function requestedReadPaths(args: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of ['file_path', 'path'] as const) {
    if (typeof args[key] === 'string') out.push(args[key]);
  }
  const raw = args['reads'];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const itemPath = isJsonObject(item) ? item.path : undefined;
      if (typeof itemPath === 'string') out.push(itemPath);
    }
  }
  return out;
}

function recordReads(convId: string, args: Record<string, unknown>): void {
  let tracked = readsByConversation.get(convId);
  for (const rawPath of requestedReadPaths(args)) {
    const absolutePath = resolveOrNull(rawPath);
    if (absolutePath === undefined) continue;
    const stat = statFile(absolutePath);
    // A missing item, a folder, a device: nothing to have read, nothing to blame.
    if (stat === undefined) continue;
    tracked ??= new Map<string, TrackedRead>();
    readsByConversation.set(convId, tracked);
    const key = trackKey(absolutePath);
    const existing = tracked.get(key);
    // Re-reading a file refreshes its snapshot and keeps its place in the order.
    if (existing) {
      existing.mtimeMs = stat.mtimeMs;
      existing.size = stat.size;
      continue;
    }
    tracked.set(key, { absolutePath, ...stat });
  }
}

/** Re-store what a file-writing tool said it touched; drop what it removed. */
function retrackPaths(convId: string, touchedPaths: readonly string[]): void {
  const tracked = readsByConversation.get(convId);
  if (!tracked || tracked.size === 0) return;
  for (const rawPath of touchedPaths) {
    const absolutePath = resolveOrNull(rawPath);
    if (absolutePath === undefined) continue;
    const key = trackKey(absolutePath);
    const entry = tracked.get(key);
    if (!entry) continue;
    const stat = statFile(absolutePath);
    if (stat === undefined) tracked.delete(key);
    else {
      entry.mtimeMs = stat.mtimeMs;
      entry.size = stat.size;
    }
  }
}

/** Re-stat every path this chat read: the fallback for a call that could have
 *  written any of them without saying which. */
function retrackAll(convId: string): void {
  const tracked = readsByConversation.get(convId);
  if (!tracked || tracked.size === 0) return;
  for (const [key, entry] of tracked) {
    const stat = statFile(entry.absolutePath);
    if (stat === undefined) tracked.delete(key);
    else {
      entry.mtimeMs = stat.mtimeMs;
      entry.size = stat.size;
    }
  }
}

/** A chat closed or `/clear`ed: its reads go with it. `undefined` clears all. */
export function clearConversationFileReads(conversationId?: string): void {
  if (conversationId === undefined) readsByConversation.clear();
  else readsByConversation.delete(conversationId);
}

/** Workspace-relative with `/` inside the workspace, absolute outside it — the
 *  spelling the model can hand straight back to a tool either way. */
function displayPath(absolutePath: string): string {
  const relative = asRelativePath(absolutePath);
  if (relative === absolutePath || path.isAbsolute(relative)) return absolutePath;
  return relative.replace(/\\/g, '/');
}

/** At most five names, so a mass rewrite on disk does not spend the context the
 *  reminder is meant to save. */
const MAX_NAMES = 5;

function reminderText(changedPaths: readonly string[]): string {
  const names = changedPaths.map(displayPath);
  if (names.length === 1)
    return (
      `[Forge] ${names[0]} changed on disk after you last read it. Read it again before ` +
      'you edit it: old_string copied from the earlier read may no longer match.'
    );
  const listed =
    names.length <= MAX_NAMES
      ? names.join(', ')
      : `${names.slice(0, MAX_NAMES).join(', ')} and ${names.length - MAX_NAMES} more`;
  return (
    `[Forge] These files changed on disk after you last read them: ${listed}. Read them ` +
    'again before you edit them: old_string copied from an earlier read may no longer match.'
  );
}

/**
 * The tell source. Registered always, so switching the setting on needs no
 * reload; it answers with nothing while the setting is off.
 *
 * Each changed path is re-stored (or dropped when it is gone) as it is reported,
 * so one change fires once: a second drain with nothing further changed is silent.
 */
export async function fileChangeSource(
  conversationId: string,
  getEnabled: () => boolean,
): Promise<MidTurnDrainResult> {
  if (!reminderEnabled(getEnabled)) return { messages: [] };
  const tracked = readsByConversation.get(conversationId);
  if (!tracked || tracked.size === 0) return { messages: [] };
  const changed: string[] = [];
  for (const [key, entry] of tracked) {
    const now = statFile(entry.absolutePath);
    if (now === undefined) {
      tracked.delete(key);
      changed.push(entry.absolutePath);
      continue;
    }
    if (now.mtimeMs !== entry.mtimeMs || now.size !== entry.size) {
      entry.mtimeMs = now.mtimeMs;
      entry.size = now.size;
      changed.push(entry.absolutePath);
    }
  }
  if (changed.length === 0) return { messages: [] };
  log.debug(`[file-change] conv=${conversationId} reported ${changed.length} changed file(s)`);
  const message: ChatMessage = {
    role: 'user',
    content: reminderText(changed),
    internal: true,
    midTurn: true,
  };
  return { messages: [message] };
}
