import * as fs from 'fs/promises';
import * as path from 'path';
import { errorMessage } from '../../util/describeError';
import { mimeFromHeader } from '../imageTool';

/** Saves match thumbnails locally for the sidebar and remote delivery; hot-linking would violate CSP and provider links can expire. Forge downloads thumbnails only, never the full-size original. */

/** Workspace-relative; `.forge/` already holds Forge's remote inbox. */
const THUMBNAIL_DIR = '.forge/image-search';
/** Searches older than this lose their thumbnails on the next search. */
const RETAIN_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_THUMBNAIL_BYTES = 512 * 1024;

const EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/webp': '.webp',
};

/** One engine-neutral match with a thumbnail, as each engine module emits it. */
export interface ThumbnailCandidate {
  url: string;
  title: string;
  source: string;
  link: string;
  /** Full-size image, else the match page — opened in the browser on request. */
  original?: string;
}

export interface SavedThumbnail extends ThumbnailCandidate {
  /** Workspace-relative, `/`-separated. */
  relativePath: string;
  absolutePath: string;
}

export interface ThumbnailDownload {
  saved: SavedThumbnail[];
  /** One reason per thumbnail that was picked but not saved. */
  failures: string[];
}

/**
 * First `limit` distinct candidates on a provider's own thumbnail host. A
 * match's page or full-size image would announce the user's IP to an arbitrary
 * site. Distinct by URL: Yandex gives every page reposting the same image the
 * same thumbnail, and the live Eiffel run picked one picture four times.
 */
export function pickThumbnails(
  candidates: readonly ThumbnailCandidate[],
  limit: number,
): ThumbnailCandidate[] {
  const seen = new Set<string>();
  const picked: ThumbnailCandidate[] = [];
  for (const candidate of candidates) {
    if (picked.length >= limit) break;
    if (!isThumbnailHost(candidate.url) || seen.has(candidate.url)) continue;
    seen.add(candidate.url);
    picked.push(candidate);
  }
  return picked;
}

export function isThumbnailHost(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'serpapi.com' ||
        parsed.hostname.endsWith('.gstatic.com') ||
        parsed.hostname === 'avatars.mds.yandex.net')
    );
  } catch {
    return false;
  }
}

export async function downloadThumbnails(
  thumbnails: readonly ThumbnailCandidate[],
  workspaceRoot: string,
  options: { stamp: number; signal?: AbortSignal; fetchImpl?: typeof fetch },
): Promise<ThumbnailDownload> {
  const base = path.join(workspaceRoot, ...THUMBNAIL_DIR.split('/'));
  await pruneOld(base, options.stamp);
  const folder = `${THUMBNAIL_DIR}/${options.stamp}`;
  await fs.mkdir(path.join(workspaceRoot, ...folder.split('/')), { recursive: true });

  const results = await Promise.all(
    thumbnails.map(async (thumbnail, index): Promise<SavedThumbnail | string> => {
      try {
        const response = await (options.fetchImpl ?? fetch)(thumbnail.url, {
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!response.ok) return `#${index + 1}: HTTP ${response.status}`;
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength > MAX_THUMBNAIL_BYTES) return `#${index + 1}: too large`;
        const mime = mimeFromHeader(bytes);
        if (!mime) return `#${index + 1}: not an image`;
        const relativePath = `${folder}/${index + 1}${EXTENSION_BY_MIME[mime] ?? '.img'}`;
        const absolutePath = path.join(workspaceRoot, ...relativePath.split('/'));
        await fs.writeFile(absolutePath, bytes);
        return { ...thumbnail, relativePath, absolutePath };
      } catch (err) {
        // The search's own abort must still end the turn, not become a footnote.
        if (options.signal?.aborted) throw err;
        return `#${index + 1}: ${errorMessage(err)}`;
      }
    }),
  );
  return {
    saved: results.filter((r): r is SavedThumbnail => typeof r !== 'string'),
    failures: results.filter((r): r is string => typeof r === 'string'),
  };
}

/**
 * Drops search folders past retention. Best-effort, as ChatAttachmentStore's
 * prune: a leftover folder costs a few KB, while a throw here would fail a
 * search that already spent quota.
 */
async function pruneOld(base: string, now: number): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(base, { withFileTypes: true });
  } catch {
    return; // first search: the folder does not exist yet
  }
  await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && /^\d+$/u.test(entry.name))
      .filter((entry) => now - Number(entry.name) > RETAIN_MS)
      .map((entry) =>
        // Expired thumbnail cache folders: a leftover costs disk and nothing
        // reads it, so a failed sweep cannot change the search answer.
        fs.rm(path.join(base, entry.name), { recursive: true, force: true }).catch(() => undefined),
      ),
  );
}
