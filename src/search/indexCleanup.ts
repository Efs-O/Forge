/**
 * Removes the index files a new save has superseded, called only after the
 * rename published the new file, so the live index is always on disk before
 * anything is removed. The save's abort signal is not consulted: the index is
 * already published, and a failed removal is logged and retried by the next
 * save.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { LEGACY_SEARCH_INDEX_FILE_NAME } from './types';
import { describeError } from '../util/describeError';
import { isMissingPath } from '../util/errorCode';
import { getLogger } from '../util/logger';
import { isProcessAlive } from '../util/processLiveness';

/** A save temp file: `embeddings.index.(json|bin).tmp-<pid>-<uuid>`. Whole-name
 * match only, so nothing else in `.forge` is ever touched. */
const TEMP_FILE_PATTERN =
  /^embeddings\.index\.(?:json|bin)\.tmp-(\d+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export async function removeSupersededIndexFiles(indexPath: string): Promise<void> {
  const folder = path.dirname(indexPath);
  let names: string[];
  try {
    names = await fs.readdir(folder);
  } catch (err) {
    getLogger().warn(`search: index cleanup could not list ${folder}: ${describeError(err)}`);
    return;
  }
  for (const name of names) {
    const isLegacyJson = name === LEGACY_SEARCH_INDEX_FILE_NAME;
    const tempMatch = TEMP_FILE_PATTERN.exec(name);
    if (!isLegacyJson && !tempMatch) continue;
    try {
      const stats = await fs.lstat(path.join(folder, name));
      if (!stats.isFile()) continue;
      // A temp file whose pid is still running belongs to a save in flight (or
      // a reused pid); a later save removes it once the process is gone.
      if (tempMatch && isProcessAlive(Number(tempMatch[1]))) continue;
      await fs.unlink(path.join(folder, name));
    } catch (err) {
      // Another window may have removed the file first: nothing is there, which
      // is success, not a warning.
      if (isMissingPath(err)) continue;
      getLogger().warn(`search: index cleanup could not remove ${name}: ${describeError(err)}`);
    }
  }
}
