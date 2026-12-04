import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { z } from 'zod';
import { writeFileAtomicSync } from '../util/atomicWrite';
import { parseJsonValue } from '../tools/jsonInput';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';

export interface ControlServerRecord {
  url: string;
  pid: number;
  startedAt: string;
  version: string;
  /** Bearer token every model route demands; regenerated on each server start,
   *  so a consumer must re-read this file after a Forge restart. */
  token: string;
}

/** The discovery record a reader must prove before trusting it. Not `.strict()`:
 *  a record written by a newer Forge stays readable to an older reader. */
export const ControlServerRecordSchema = z.object({
  url: z.string(),
  pid: z.number().int(),
  startedAt: z.string(),
  version: z.string(),
  token: z.string(),
});

const log = getLogger();

export interface IControlServerRegistry {
  publish(record: ControlServerRecord): void;
  removeIfOwned(pid: number): void;
}

/** Where the discovery record lives. Windows: `%LOCALAPPDATA%\forge-llm\…`;
 *  anywhere LOCALAPPDATA is unset (macOS/Linux) `~/.forge/…`, so a consumer can
 *  read the token there too. `home` is injectable for tests. Treat an empty
 *  `localAppData` as unset: an explicit `undefined` re-applies the env default,
 *  so a non-Windows test must pass `''`, not `undefined`. Returns null only
 *  when neither LOCALAPPDATA nor a home directory is available. */
export function controlServerRegistryPath(
  localAppData = process.env.LOCALAPPDATA,
  home = os.homedir(),
): string | null {
  if (localAppData) return path.join(localAppData, 'forge-llm', 'control-server.json');
  return home ? path.join(home, '.forge', 'control-server.json') : null;
}

/** Read the current control-server bearer token; callers must not cache it across server starts. */
export function readControlServerToken(
  filePath = controlServerRegistryPath() ?? '',
): string | null {
  if (!filePath) return null;
  try {
    const checked = ControlServerRecordSchema.safeParse(
      parseJsonValue(fs.readFileSync(filePath, 'utf8')),
    );
    if (!checked.success) {
      log.warn(
        `[control-server] discovery record ${filePath} did not parse: ${describeError(checked.error)}`,
      );
      return null;
    }
    return checked.data.token.length > 0 ? checked.data.token : null;
  } catch (error) {
    // No record yet is the normal answer before the control server has started.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    log.warn(
      `[control-server] could not read the discovery record ${filePath}: ${describeError(error)}`,
    );
    return null;
  }
}

/** Atomic localhost control-server discovery record for external Forge clients. */
export class ControlServerRegistry implements IControlServerRegistry {
  constructor(private readonly filePath: string) {}

  publish(record: ControlServerRecord): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    writeFileAtomicSync(this.filePath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  }

  removeIfOwned(pid: number): void {
    let record: unknown;
    try {
      record = parseJsonValue(fs.readFileSync(this.filePath, 'utf8'));
    } catch (error) {
      // Nothing to remove when there is no record; anything else is worth knowing.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn(
          `[control-server] could not read the discovery record ${this.filePath}: ${describeError(error)}`,
        );
      }
      return;
    }
    if (!isRecordOwnedBy(record, pid)) return;
    fs.rmSync(this.filePath, { force: true });
  }
}

function isRecordOwnedBy(value: unknown, pid: number): boolean {
  const checked = ControlServerRecordSchema.safeParse(value);
  if (!checked.success) {
    log.warn(
      `[control-server] discovery record did not parse, so it was left in place: ${describeError(checked.error)}`,
    );
    return false;
  }
  return checked.data.pid === pid;
}
