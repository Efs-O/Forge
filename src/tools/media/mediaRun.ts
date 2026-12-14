/** Shared media run paths and adapter invocation; outputs, job files, and manifests stay in the workspace for the user to keep or replay. */
import * as fs from 'fs/promises';
import * as path from 'path';
import { writeFileAtomic } from '../../util/atomicWrite';
import { getLogger } from '../../util/logger';
import { randomBytes } from 'crypto';

/** The adapter's own run-id rule (`media_job._RUN_ID`). */
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

export interface MediaRunFolders {
  runId: string;
  runDir: string;
  inputDir: string;
  outputDir: string;
}

function newRunId(now = Date.now()): string {
  return `m${now.toString(36)}-${randomBytes(3).toString('hex')}`;
}

/**
 * Create the run folder and the sub-folders the adapters insist on: ComfyUI's
 * `temp_dir` and `user_dir` must be inside the run (`media_comfy.start_owned_comfyui`
 * refuses otherwise), and `logs` is where the adapter's own evidence lands.
 */
export async function prepareRunFolders(
  media: { output_dir: string },
  kind: 'video' | 'music',
  workspaceRoot: string,
  runId = newRunId(),
): Promise<MediaRunFolders> {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new Error(`media: run id "${runId}" is not one the adapter will accept.`);
  }
  // path.resolve honours an absolute output_dir and resolves a relative one
  // against the workspace, the same rule mediaJobFile.absolutePath applies to every
  // other configured path.
  const runDir = path.resolve(workspaceRoot, media.output_dir, kind, runId);
  const folders: MediaRunFolders = {
    runId,
    runDir,
    inputDir: path.join(runDir, 'input'),
    outputDir: path.join(runDir, 'output'),
  };
  try {
    await fs.mkdir(path.join(runDir, 'temp'), { recursive: true });
    await fs.mkdir(folders.inputDir, { recursive: true });
    await fs.mkdir(folders.outputDir, { recursive: true });
    await fs.mkdir(path.join(runDir, 'user'), { recursive: true });
    await fs.mkdir(path.join(runDir, 'logs'), { recursive: true });
  } catch (error) {
    // A half-built folder is an orphan nothing describes: the caller never gets
    // `folders` back, so it cannot answer for what this call made. Removing only
    // the run dir — never `output_dir` or the `kind` folder above it, which may
    // hold earlier runs — is the one cleanup that can still happen here.
    await removeRunFolderAfterFailedSetup(runDir);
    throw error;
  }
  return folders;
}

/**
 * Remove a run folder this call created, for the one case that asks for it: setup
 * threw before any render child existed, so the folder holds nothing a user would
 * want and no manifest will ever describe it. A removal that fails is logged, never
 * thrown — the caller is already reporting the real failure, and losing that message
 * to a locked file would be worse than leaving an empty folder.
 */
export async function removeRunFolderAfterFailedSetup(runDir: string): Promise<void> {
  try {
    await fs.rm(runDir, { recursive: true, force: true });
  } catch (error) {
    getLogger().warn(
      `[media] The run folder ${runDir} could not be removed after setup failed: ` +
        `${error instanceof Error ? error.message : String(error)}.`,
    );
  }
}

/**
 * How the shipped adapter is started: one Python, one job file, no shell.
 * `media.comfyui.python` is the only configured interpreter, and
 * `media_job.require_cuda_environment` refuses the job unless the device mask
 * was set before Python started, so the mask travels in the child's env.
 */
export function adapterInvocation(
  adaptersDir: string,
  python: string,
  jobFile: string,
  runDir: string,
  cudaDevices: readonly number[],
  extraEnv: NodeJS.ProcessEnv = {},
): {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
} {
  return {
    command: python,
    args: [path.join(adaptersDir, 'media_job.py'), jobFile],
    cwd: runDir,
    env: {
      CUDA_VISIBLE_DEVICES: cudaDevices.join(','),
      CUDA_DEVICE_ORDER: 'PCI_BUS_ID',
      ...extraEnv,
    },
  };
}

/** `render-notes.txt`, the one file a run's own reports live in. */
const RUN_NOTES_FILE = 'render-notes.txt';

/**
 * Notes the tool itself produced for a run — an engine-limit trim, a lyric
 * source, or a sentence removed for SA3. The final job also carries these in
 * `tool_reports`; the exit notice keeps the text available if the adapter did
 * not write a manifest. This is the FIRST write of the file: it replaces what
 * is there, which is right for the stage that owns the report list and wrong
 * for anything that comes after it.
 */
export async function writeRunNotes(runDir: string, lines: readonly string[]): Promise<void> {
  if (lines.length === 0) return;
  await writeFileAtomic(path.join(runDir, RUN_NOTES_FILE), `${lines.join('\n')}\n`);
}

/**
 * Add lines to the run's notes without losing what is already there: the later
 * reports — did the finished file reach a chat, why a render was refused — come
 * after the stage that wrote the caption and tempo notes, and overwriting there
 * would delete them. What is already written is kept byte for byte: a re-write
 * that trimmed every line and dropped the blank ones would reformat lines this
 * call did not write. A line the file already carries is not written twice, so a
 * delivery that runs again cannot double the report.
 */
export async function appendRunNotes(runDir: string, lines: readonly string[]): Promise<void> {
  const file = path.join(runDir, RUN_NOTES_FILE);
  const additions = lines.map((line) => line.trim()).filter(Boolean);
  if (additions.length === 0) return;
  let existing = '';
  try {
    existing = await fs.readFile(file, 'utf8');
  } catch {
    // No notes file yet is the normal case: a video run never had a first write.
  }
  const known = new Set(existing.split('\n').map((line) => line.trim()));
  const fresh = additions.filter((line) => !known.has(line));
  if (fresh.length === 0) return;
  const joined = fresh.join('\n');
  await writeFileAtomic(
    file,
    existing === '' || existing.endsWith('\n')
      ? `${existing}${joined}\n`
      : `${existing}\n${joined}\n`,
  );
}

/** A quiet file check: a path that cannot be stat'd is simply not a file. */
export async function isFileQuiet(candidate: string): Promise<boolean> {
  try {
    return (await fs.stat(candidate)).isFile();
  } catch {
    return false;
  }
}
