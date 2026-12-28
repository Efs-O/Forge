import * as fs from 'fs/promises';
import * as path from 'path';
import { describeError } from './describeError';
import { errorCode } from './errorCode';
import { getLogger } from './logger';

/**
 * Heartbeat temps a lease holder leaves when it dies between writing one and
 * renaming it over the lease file: `<lease file>.<token>.heartbeat-<ms>.tmp`.
 * Nothing writes such a file again, so the next successful acquire of the same
 * lease removes the ones older than the stale horizon. A fresh one may be a live
 * holder's write in progress and stays.
 */

const log = getLogger();

const HEARTBEAT_TEMP = /\.heartbeat-\d+\.tmp$/u;

export async function removeOrphanHeartbeatTemps(
  leaseFilePath: string,
  staleAfterMs: number,
): Promise<void> {
  const directory = path.dirname(leaseFilePath);
  const prefix = `${path.basename(leaseFilePath)}.`;
  let names: string[];
  try {
    names = await fs.readdir(directory);
  } catch (error) {
    log.warn(
      `[lease] could not list ${directory} for orphan heartbeat temps: ${describeError(error)}`,
    );
    return;
  }
  const horizon = Date.now() - staleAfterMs;
  for (const name of names) {
    if (!name.startsWith(prefix) || !HEARTBEAT_TEMP.test(name)) continue;
    const temp = path.join(directory, name);
    try {
      const stat = await fs.stat(temp);
      if (stat.mtimeMs > horizon) continue;
      await fs.unlink(temp);
    } catch (error) {
      // Gone already: another window swept it, or its rename landed.
      if (errorCode(error) === 'ENOENT') continue;
      log.warn(`[lease] could not remove orphan heartbeat temp ${temp}: ${describeError(error)}`);
    }
  }
}
