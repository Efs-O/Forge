import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { describeError } from '../../util/describeError';
import { isMissingPath } from '../../util/errorCode';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CopilotWorkspaceSchema = z
  .object({
    id: z.string().min(1),
    cwd: z.string().min(1),
    name: z.string().optional(),
    updated_at: z.string().optional(),
  })
  .passthrough();

export interface CopilotSessionMeta {
  sessionId: string;
  cwd: string;
  title: string;
  updatedAtMs: number;
}

function copilotSessionStateDir(home: string = os.homedir()): string {
  return path.join(home, '.copilot', 'session-state');
}

async function readWorkspaceYaml(
  dir: string,
  expectedId: string,
): Promise<CopilotSessionMeta | undefined> {
  const filePath = path.join(dir, expectedId, 'workspace.yaml');
  let raw: string;
  try {
    raw = await fsp.readFile(filePath, 'utf8');
  } catch (error) {
    if (isMissingPath(error)) return undefined;
    throw new Error(`Could not read Copilot session file "${filePath}": ${describeError(error)}`, {
      cause: error,
    });
  }
  let parsedYaml: unknown;
  try {
    parsedYaml = parseYaml(raw);
  } catch (error) {
    throw new Error(`Malformed Copilot session file "${filePath}": ${describeError(error)}`, {
      cause: error,
    });
  }
  const parsed = CopilotWorkspaceSchema.safeParse(parsedYaml);
  if (!parsed.success) {
    throw new Error(
      `Malformed Copilot session file "${filePath}": ${parsed.error.issues.map((i) => i.message).join('; ')}`,
    );
  }
  const data = parsed.data;
  if (data.id.toLowerCase() !== expectedId.toLowerCase()) {
    throw new Error(
      `Malformed Copilot session file "${filePath}": id "${data.id}" does not match "${expectedId}"`,
    );
  }
  const trimmedName = data.name?.trim();
  const updatedAtMs = data.updated_at ? Date.parse(data.updated_at) || 0 : 0;
  return {
    sessionId: data.id,
    cwd: data.cwd,
    title: trimmedName ? trimmedName : data.id,
    updatedAtMs,
  };
}

/**
 * Look up a single Copilot session in `~/.copilot/session-state/<uuid>/workspace.yaml`.
 * Non-UUID ids return `undefined` without touching the disk.
 */
export async function findCopilotSessionInStore(
  sessionId: string,
  home: string = os.homedir(),
): Promise<CopilotSessionMeta | undefined> {
  if (!UUID_RE.test(sessionId)) return undefined;
  return readWorkspaceYaml(copilotSessionStateDir(home), sessionId);
}

/**
 * List Copilot sessions from `~/.copilot/session-state/<uuid>/workspace.yaml`.
 * One malformed session file is recorded in `errors` while the rest are kept.
 */
export async function listCopilotSessions(
  home: string = os.homedir(),
): Promise<{ sessions: CopilotSessionMeta[]; errors: string[] }> {
  const dir = copilotSessionStateDir(home);
  let entries: string[];
  try {
    entries = await fsp.readdir(dir);
  } catch (error) {
    if (isMissingPath(error)) return { sessions: [], errors: [] };
    throw new Error(`Could not read Copilot store "${dir}": ${describeError(error)}`, {
      cause: error,
    });
  }
  const uuidEntries = entries.filter((name) => UUID_RE.test(name));
  const results = await Promise.allSettled(uuidEntries.map((id) => readWorkspaceYaml(dir, id)));
  const sessions: CopilotSessionMeta[] = [];
  const errors: string[] = [];
  for (const result of results) {
    if (result.status === 'fulfilled') {
      if (result.value) sessions.push(result.value);
    } else {
      errors.push(`Copilot session read failed: ${describeError(result.reason)}`);
    }
  }
  return { sessions, errors };
}
