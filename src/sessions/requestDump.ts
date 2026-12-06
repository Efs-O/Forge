import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { RequestStatsRow } from './requestStats';
import { writeFileAtomic } from '../util/atomicWrite';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';
import { isJsonObject, parseJson, parseJsonValue } from '../util/jsonInput';
import { logDetachedRejection } from '../util/detachedPromise';
import { errorCode } from '../util/errorCode';

const TEMP_MAX_AGE_MS = 10 * 60_000;
const PRUNE_INTERVAL_MS = 60_000;
const log = getLogger();
// one-per-host counter: the log correlation id for every dump this host writes.
let sequence = 0;

export function requestDumpsDirectory(): string {
  return path.join(os.homedir(), '.forge', 'requests');
}

export interface PruneRequestDumpsOptions {
  maxBytes?: number;
  now?: number;
}

function isMissing(error: unknown): boolean {
  return errorCode(error) === 'ENOENT';
}

function isSafeConversationId(id: string): boolean {
  return /^[A-Za-z0-9_-]+$/u.test(id) && id !== '.' && id !== '..';
}

function warnFailure(message: string, error: unknown): void {
  if (isMissing(error)) return;
  log.warn(`[requestDump] ${message}: ${error instanceof Error ? error.message : String(error)}`);
}

interface DumpFile {
  directory: string;
  filename: string;
  filePath: string;
  size: number;
  sentAtMs: number | undefined;
}

function sentAtFromJson(raw: string, filename: string): number | undefined {
  const json = parseJson(raw);
  if (!json.ok) {
    log.warn(
      `[requestDump] could not read sent_at_ms from ${filename}: ${describeError(json.error)}`,
    );
    return undefined;
  }
  if (!isJsonObject(json.value)) return undefined;
  const sentAt = json.value['sent_at_ms'];
  return typeof sentAt === 'number' && Number.isFinite(sentAt) ? sentAt : undefined;
}

/** One file in one conversation folder: a stale temporary file or an expired
 *  dump is deleted, a live one is returned for the byte cap to judge. */
async function pruneDumpFile(
  directory: string,
  filePath: string,
  filename: string,
  now: number,
  maxBytes: number | undefined,
): Promise<DumpFile | undefined> {
  const stat = await fs.promises.stat(filePath);
  if (filename.endsWith('.tmp')) {
    if (stat.mtimeMs < now - TEMP_MAX_AGE_MS) await fs.promises.unlink(filePath);
    return undefined;
  }
  const expiry = /^(\d+)-[^/]+\.json$/u.exec(filename)?.[1];
  if (!expiry || Number(expiry) >= now) {
    if (filename.endsWith('.json') && maxBytes !== undefined) {
      const raw = await fs.promises.readFile(filePath, 'utf8');
      return {
        directory,
        filename,
        filePath,
        size: stat.size,
        sentAtMs: sentAtFromJson(raw, filename),
      };
    }
    return undefined;
  }
  await fs.promises.unlink(filePath);
  return undefined;
}

/** The dumps still worth keeping in one conversation folder, after its stale
 *  temporary files and expired dumps are gone. A folder that cannot be read is
 *  reported and skipped: another process may already be removing it. */
async function scanConversationFolder(
  root: string,
  folder: fs.Dirent,
  now: number,
  maxBytes: number | undefined,
): Promise<DumpFile[]> {
  const directory = path.join(root, folder.name);
  let files: fs.Dirent[];
  try {
    files = await fs.promises.readdir(directory, { withFileTypes: true });
  } catch (error) {
    warnFailure(`could not list conversation folder ${folder.name}`, error);
    return [];
  }
  const dumps: DumpFile[] = [];
  for (const file of files) {
    if (!file.isFile()) continue;
    try {
      const dump = await pruneDumpFile(
        directory,
        path.join(directory, file.name),
        file.name,
        now,
        maxBytes,
      );
      if (dump) dumps.push(dump);
    } catch (error) {
      warnFailure(`could not prune ${file.name}`, error);
    }
  }
  return dumps;
}

/** Oldest send first; a dump whose send time cannot be read sorts by name, so
 *  the order is the same on every run. */
function byOldestFirst(a: DumpFile, b: DumpFile): number {
  if (a.sentAtMs !== undefined && b.sentAtMs !== undefined && a.sentAtMs !== b.sentAtMs)
    return a.sentAtMs - b.sentAtMs;
  return a.filename.localeCompare(b.filename);
}

/** Delete the oldest dumps until the tree fits the cap. A file that is already
 *  gone still counts as freed: the cap is about bytes on disk. */
async function enforceByteCap(dumps: DumpFile[], maxBytes: number): Promise<void> {
  let totalBytes = dumps.reduce((total, dump) => total + dump.size, 0);
  dumps.sort(byOldestFirst);
  for (const dump of dumps) {
    if (totalBytes <= maxBytes) break;
    try {
      await fs.promises.unlink(dump.filePath);
      totalBytes -= dump.size;
    } catch (error) {
      if (isMissing(error)) totalBytes -= dump.size;
      else warnFailure(`could not enforce size cap for ${dump.filename}`, error);
    }
  }
}

/** Conversation folders the prune above left empty. */
async function removeEmptyFolders(root: string, folders: fs.Dirent[]): Promise<void> {
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    const directory = path.join(root, folder.name);
    try {
      if ((await fs.promises.readdir(directory)).length === 0) {
        await fs.promises.rmdir(directory);
      }
    } catch (error) {
      if (!isMissing(error) && errorCode(error) !== 'ENOTEMPTY') {
        warnFailure(`could not remove empty conversation folder ${folder.name}`, error);
      }
    }
  }
}

/** Prune expired/crash-leftover dumps, then enforce the configured byte cap. */
export async function pruneRequestDumps(
  root: string,
  options: PruneRequestDumpsOptions = {},
): Promise<void> {
  const now = options.now ?? Date.now();
  let folders: fs.Dirent[];
  try {
    folders = await fs.promises.readdir(root, { withFileTypes: true });
  } catch (error) {
    warnFailure('could not list dump folder', error);
    return;
  }

  const dumps: DumpFile[] = [];
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    dumps.push(...(await scanConversationFolder(root, folder, now, options.maxBytes)));
  }

  if (options.maxBytes !== undefined) await enforceByteCap(dumps, options.maxBytes);

  await removeEmptyFolders(root, folders);
}

export interface RequestDumpInput {
  conversationId: string;
  request: string;
  url: string;
  model: string;
  sentAtMs: number;
  stats: RequestStatsRow;
}

export interface RequestDumpSettings {
  maxBytes: number;
  keepHours: number;
}

/** Queues disk work away from the client callback so it cannot delay a turn. */
export class RequestDumpWriter {
  private readonly disabledConversations = new Set<string>();
  private readonly writeWarnings = new Set<string>();
  private readonly oversizedWarnings = new Set<string>();
  private lastPrunedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly root = requestDumpsDirectory(),
    private readonly warn: (message: string) => void = (message) => log.warn(message),
  ) {}

  enqueue(input: RequestDumpInput, settings: RequestDumpSettings): void {
    if (this.disabledConversations.has(input.conversationId)) return;
    setImmediate(() =>
      logDetachedRejection(this.write(input, settings), 'sessions: write a request dump'),
    );
  }

  private async write(input: RequestDumpInput, settings: RequestDumpSettings): Promise<void> {
    const id = input.conversationId;
    if (this.disabledConversations.has(id)) return;
    try {
      if (!isSafeConversationId(id)) throw new Error('invalid conversation id');
      const request = parseJsonValue(input.request);
      const expiresAtMs = input.sentAtMs + settings.keepHours * 60 * 60_000;
      const filename = `${expiresAtMs}-${process.pid}-${++sequence}.json`;
      const directory = path.join(this.root, id);
      const target = path.join(directory, filename);
      const content = JSON.stringify({
        request,
        url: input.url,
        model: input.model,
        conversationId: id,
        sent_at_ms: input.sentAtMs,
        stats: input.stats,
      });
      const bytes = Buffer.byteLength(content, 'utf8');
      if (bytes > settings.maxBytes) {
        if (!this.oversizedWarnings.has(id)) {
          this.oversizedWarnings.add(id);
          this.warn(
            `[requestDump] skipped oversized request dump for conversation ${id} (${bytes} bytes)`,
          );
        }
        return;
      }
      await fs.promises.mkdir(directory, { recursive: true });
      // Flush the temporary file before rename so a power loss cannot leave a correctly sized but empty dump.
      await writeFileAtomic(target, content);
    } catch (error) {
      this.disabledConversations.add(id);
      if (!this.writeWarnings.has(id)) {
        this.writeWarnings.add(id);
        this.warn(
          `[requestDump] disabled request dumps for conversation ${id} after write failure: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return;
    }

    const now = Date.now();
    if (now - this.lastPrunedAt < PRUNE_INTERVAL_MS) return;
    this.lastPrunedAt = now;
    try {
      await pruneRequestDumps(this.root, { maxBytes: settings.maxBytes, now });
    } catch (error) {
      warnFailure('post-write prune failed', error);
    }
  }
}

/** Remove all request bodies for a deleted conversation. */
export async function deleteRequestDumps(
  conversationId: string,
  root = requestDumpsDirectory(),
): Promise<void> {
  if (!isSafeConversationId(conversationId)) {
    log.warn('[requestDump] refused to delete dumps for an invalid conversation id');
    return;
  }
  try {
    const directory = path.join(root, conversationId);
    const files = await fs.promises.readdir(directory);
    for (const filename of files) {
      try {
        await fs.promises.unlink(path.join(directory, filename));
      } catch (error) {
        warnFailure(`could not delete ${filename} for conversation ${conversationId}`, error);
      }
    }
    try {
      await fs.promises.rmdir(directory);
    } catch (error) {
      if (!isMissing(error) && errorCode(error) !== 'ENOTEMPTY') {
        warnFailure(`could not remove folder for conversation ${conversationId}`, error);
      }
    }
  } catch (error) {
    warnFailure(`could not delete request dumps for conversation ${conversationId}`, error);
  }
}
