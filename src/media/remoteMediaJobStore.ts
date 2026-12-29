/** Durable store for remote media jobs: one folder and job record per job,
 * plus the files it is allowed to serve. Execution policy lives elsewhere.
 */
import * as fs from 'fs/promises';
import * as path from 'path';
import { z } from 'zod';
import { writeFileAtomic } from '../util/atomicWrite';
import {
  UserNotificationService,
  type FileDeliveryResult,
} from '../sidebar/UserNotificationService';
import {
  REMOTE_MEDIA_JOB_STATES,
  REMOTE_MEDIA_TOOLS,
  type RemoteMediaJobStatus,
  type RemoteMediaTool,
} from './remoteMediaContract';
import { parseJson } from '../util/jsonInput';
import { describeError } from '../util/describeError';
import { getLogger } from '../util/logger';
import { errorCode } from '../util/errorCode';
import { getHostIdentity } from '../agentMesh/state/hostIdentity';

export type JobState = RemoteMediaJobStatus['state'];
export type JobFile = NonNullable<RemoteMediaJobStatus['files']>[number];
/** A listed file plus where it sits inside the job folder, for the file route. */
export type StoredFile = JobFile & { path: string };

/** What `job.json` holds. `pid` + `owner_started_at` are the dead-owner pair the
 *  sweep reads: a `queued` job whose owner window is gone can never start. The
 *  start time is the pid-reuse guard — after a reboot the recorded pid is
 *  somebody else's process, and a pid alone then reads as an alive owner
 *  (BL-095). Absent means a record written before the pair existed, which the
 *  sweep treats as alive rather than guessing. */
const jobRecordSchema = z.object({
  id: z.string().min(1),
  tool: z.enum(REMOTE_MEDIA_TOOLS),
  client: z.string(),
  state: z.enum(REMOTE_MEDIA_JOB_STATES),
  pid: z.number(),
  owner_started_at: z.number().optional(),
  started_at: z.number(),
  created_at: z.number(),
  ended_at: z.number().optional(),
  error: z.string().optional(),
  result: z.string().optional(),
  files: z
    .array(
      z.object({
        name: z.string(),
        bytes: z.number(),
        kind: z.enum(['image', 'video', 'audio', 'text']),
        path: z.string(),
      }),
    )
    .optional(),
  inputs: z.array(z.string()).optional(),
});
export type JobRecord = z.infer<typeof jobRecordSchema>;

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
};

export function mimeOf(fileName: string): string {
  return MIME_BY_EXTENSION[path.extname(fileName).toLowerCase()] ?? 'text/plain';
}

export function kindOf(fileName: string): JobFile['kind'] {
  const mime = mimeOf(fileName);
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'text';
}

/** A plain relative path: no drive, no root, no `..` segment. */
export function isPlainRelative(value: string): boolean {
  if (path.win32.isAbsolute(value) || path.posix.isAbsolute(value)) return false;
  if (/^[\\/]/u.test(value)) return false;
  return !value.split(/[\\/]/u).includes('..');
}

export function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Read one job's record; a missing or corrupt `job.json` reads as undefined. */
export async function readRecord(dir: string): Promise<JobRecord | undefined> {
  const file = path.join(dir, 'job.json');
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    // A job folder with no record yet is the normal case; anything else says
    // the folder is there but unreadable, which is worth seeing.
    if (errorCode(error) !== 'ENOENT')
      getLogger().warn(`remote media: reading ${file} failed: ${describeError(error)}`);
    return undefined;
  }
  const parsed = parseJson(text);
  if (!parsed.ok) {
    getLogger().warn(`remote media: ${file} is not JSON: ${describeError(parsed.error)}`);
    return undefined;
  }
  const checked = jobRecordSchema.safeParse(parsed.value);
  if (!checked.success) {
    getLogger().warn(`remote media: ${file} is not a job record: ${checked.error.message}`);
    return undefined;
  }
  return checked.data;
}

/** `writeFileAtomic`, so a crash leaves the old record or the new one, never a
 *  half-written one the sweep would then read as corrupt. */
export async function writeFileRecord(dir: string, record: JobRecord): Promise<void> {
  await writeFileAtomic(path.join(dir, 'job.json'), `${JSON.stringify(record, null, 2)}\n`);
}

/** The status the laptop sees, projected from the record: never more fields. */
export function statusOf(record: JobRecord): RemoteMediaJobStatus {
  return {
    id: record.id,
    state: record.state,
    ...(record.error === undefined ? {} : { error: record.error }),
    ...(record.result === undefined ? {} : { result: record.result }),
    ...(record.files === undefined
      ? {}
      : { files: record.files.map(({ name, bytes, kind }) => ({ name, bytes, kind })) }),
  };
}

/** One job: its folder, its abort, and the files its tool delivered. */
export class Job {
  readonly dir: string;
  readonly outDir: string;
  readonly inputsDir: string;
  readonly controller = new AbortController();
  /** Absolute paths the job-scoped tool "delivered"; recorded, sent nowhere. */
  readonly delivered = new Set<string>();
  state: JobState = 'queued';
  error: string | undefined;
  result: string | undefined;
  files: StoredFile[] | undefined;
  /** True once the job is terminal; a late handler answer is then ignored. */
  terminal = false;
  /** When the job reached a terminal state. The sweep's TTL counts from this,
   *  not from `createdAt`: a job that waited in the queue must keep its files
   *  for a whole TTL after it ended, not have them swept as it settles. */
  endedAt: number | undefined;
  readonly createdAt = Date.now();

  constructor(
    readonly id: string,
    readonly tool: RemoteMediaTool,
    readonly client: string,
    readonly args: Record<string, unknown>,
    root: string,
  ) {
    this.dir = path.join(root, id);
    this.outDir = path.join(this.dir, 'out');
    this.inputsDir = path.join(this.dir, 'inputs');
  }
}

/** The record for a job's current state, as `job.json` holds it. */
export function recordOf(job: Job): JobRecord {
  // One source for the dead-owner pair (BL-095): `getHostIdentity` reads this
  // process's OS start time, caches it, and falls back to the stable
  // `process.uptime()` estimate only when that read fails. Recording a call-time
  // `Date.now()` instead is the mistake `hostIdentity.ts:144-155` names: a later
  // reader that CAN ask the OS sees a gap wider than `START_TIME_TOLERANCE_MS`
  // and calls this live process a recycled pid, which is how a live window's lock
  // once got stolen.
  const host = getHostIdentity();
  return {
    id: job.id,
    tool: job.tool,
    client: job.client,
    state: job.state,
    pid: host.pid,
    owner_started_at: host.startedAt,
    started_at: job.createdAt,
    created_at: job.createdAt,
    ...(job.endedAt === undefined ? {} : { ended_at: job.endedAt }),
    ...(job.error === undefined ? {} : { error: job.error }),
    ...(job.result === undefined ? {} : { result: job.result }),
    ...(job.files === undefined ? {} : { files: job.files }),
  };
}

/**
 * The job's stand-in for the window's notification service.
 *
 * A tool that "delivers" a file has produced a result the laptop can fetch;
 * nothing is sent to any desktop chat, because no desktop chat asked.
 */
export class JobNotifier extends UserNotificationService {
  constructor(private readonly record: (absolutePath: string) => void) {
    super();
  }

  override async deliverFile(
    event: Parameters<UserNotificationService['deliverFile']>[0],
  ): Promise<FileDeliveryResult> {
    this.record(event.imagePath !== undefined ? event.imagePath : event.mediaFile.workspacePath);
    return { kind: 'queued', chats: 0 };
  }

  override async deliverImageUnbudgeted(
    brake: 'confirm_each',
    event: Parameters<UserNotificationService['deliverImageUnbudgeted']>[1],
  ): Promise<number> {
    void brake;
    this.record(event.imagePath);
    return 0;
  }
}
