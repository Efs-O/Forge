/**
 * The only place a job may touch the network (D5).
 *
 * A job fetches only from a host in `allowed_hosts`; anything else is refused
 * with a message naming the config key. Responses are cached by ETag so a
 * 304 counts as "unchanged" and does not burn the API's rate budget.
 *
 * Unauthenticated by design: these are public GitHub endpoints, and a job that
 * needed a token would be a credential the scheduler can rotate — out of scope
 * for v1.
 */

import { createWriteStream } from 'fs';
import { Readable } from 'stream';
import { z } from 'zod';
import { readTextCapped } from '../util/readTextCapped';
import { parseJsonValue } from '../util/jsonInput';

export interface JobsFetchOptions {
  /** The host a job is allowed to reach. A job may only fetch from these. */
  allowedHosts: readonly string[];
  /** ETag cache. Keyed by `<jobId>|<url>` once `cacheKeyPrefix` is set, so two
   *  jobs never share an entry. This module owns writing and eviction; the
   *  caller only owns how long the map lives. */
  etagCache: Map<string, JobsFetchCacheEntry>;
  /**
   * When true, fetch fresh: do not send `If-None-Match` and do not read or
   * write the ETag cache. The `llamacpp_update` action uses this to re-read a
   * release by tag so the digests it verifies against are authoritative, not a
   * stale cached observation.
   */
  forceFresh?: boolean;
  /**
   * Namespaces this caller's entries in the shared ETag cache. The scheduler
   * passes the job id: two jobs watching the same URL must not share an ETag,
   * or the second one's first run gets a 304 and never establishes a baseline.
   */
  cacheKeyPrefix?: string;
  /** Cap on the response body read into memory. Defaults to 8 MiB; injectable
   *  so the cap itself is testable without a huge fixture. */
  maxBytes?: number;
}

export interface JobsFetchResult {
  /** The response body, including the cached body for a 304 when available. */
  body: string;
  /** The new ETag to cache, when the server sent one. */
  etag: string | null;
}

export interface JobsFetchCacheEntry {
  etag: string;
  body: string;
}

export class JobsFetchRefusedError extends Error {
  constructor(host: string) {
    super(
      `Forge: job may not fetch from "${host}" — add it to jobs.allowed_hosts in .forge/config.yaml`,
    );
    this.name = 'JobsFetchRefusedError';
  }
}

/** The maximum body a job will read into memory. A release list is tens of KB;
 *  anything near this is a misconfigured endpoint, not a check. */
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 10;

/**
 * Time limits for a job's network operation. `JobScheduler.tick` keeps
 * `this.running` set until `runJob` returns and every later tick returns early
 * while it is set, so one request that is accepted but never answered used to
 * stop every job in every window, silently. An API read gets this whole budget
 * for its response and body; a download reuses it for the response only and
 * guards its body by bytes instead — see `DOWNLOAD_STALL_TIMEOUT_MS`.
 */
export const FETCH_TIMEOUT_MS = 30_000;

/**
 * How long a download may go without a byte arriving before the connection is
 * treated as dead. Deliberately NOT a limit on the download's total time:
 * `DEFAULT_MAX_DOWNLOAD_BYTES` allows 2 GiB, and a slow line streaming an asset
 * that big is healthy yet cannot finish inside any fixed budget — a total limit
 * failed it every run and the job backed off for good. The rearmed gap between
 * chunks is what catches the real failure, a stalled connection.
 */
export const DOWNLOAD_STALL_TIMEOUT_MS = 60_000;

/**
 * Bound one job network operation by wall-clock time, including the body read.
 * On a timeout the operation fails with a message naming the limit, rather than
 * leaving the scheduler's tick open forever.
 */
async function withJobTimeout<T>(
  what: string,
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await run(controller.signal);
  } catch (err) {
    // The abort is ours, so report the limit rather than the bare abort error
    // the fetch or the stream hands back.
    if (controller.signal.aborted) {
      throw new Error(`Forge: job ${what} did not answer within ${timeoutMs} ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Cap on ETag cache entries. The map is shared by every job for the
 *  scheduler's lifetime, and a key can change on every run (the issue check's
 *  comments URL carries the comment count), so without a cap it grows forever.
 *  Generous on purpose: a handful of URLs per job, many jobs. */
export const MAX_ETAG_CACHE_ENTRIES = 256;

/**
 * Store a cache entry, then drop the oldest entries past the cap (`Map` keeps
 * insertion order, so the oldest is the first key). Eviction is always safe: a
 * missing entry only means the next request sends no `If-None-Match` and reads
 * a fresh 200 body — it can never produce a wrong observation.
 */
function setEtagCacheEntry(
  cache: Map<string, JobsFetchCacheEntry>,
  key: string,
  entry: JobsFetchCacheEntry,
): void {
  cache.delete(key);
  cache.set(key, entry);
  for (const oldest of cache.keys()) {
    if (cache.size <= MAX_ETAG_CACHE_ENTRIES) break;
    cache.delete(oldest);
  }
}

/** Assert a URL's host is allowed, returning the lowercased host. */
function gateHost(url: string, allowedHosts: readonly string[], what: string): string {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    throw new Error(`Forge: job ${what} URL is not a valid URL: ${url}`);
  }
  if (!allowedHosts.some((h) => h.toLowerCase() === host)) {
    throw new JobsFetchRefusedError(host);
  }
  return host;
}

/** Fetch with the host gate re-checked at every redirect hop.
 * Return the final non-redirect response and the host that served it.
 */
async function fetchGated(
  url: string,
  allowedHosts: readonly string[],
  headers: Record<string, string>,
  what: string,
  signal: AbortSignal,
): Promise<{ response: Response; host: string }> {
  let currentUrl = url;
  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop++) {
    const host = gateHost(currentUrl, allowedHosts, what);
    const response = await fetch(currentUrl, { redirect: 'manual', headers, signal });
    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      const location = response.headers.get('location');
      if (!location) {
        throw new Error(`Forge: job ${what} redirect from ${host} had no Location header`);
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    return { response, host };
  }
  throw new Error(`Forge: job ${what} exceeded ${MAX_REDIRECT_HOPS} redirects`);
}

/**
 * Fetch a URL, gated by `allowed_hosts` and ETag-cached. Throws
 * `JobsFetchRefusedError` when the host is not allowed.
 */
export async function jobsFetch(url: string, options: JobsFetchOptions): Promise<JobsFetchResult> {
  return await withJobTimeout('fetch', FETCH_TIMEOUT_MS, (signal) =>
    jobsFetchOnce(url, options, signal),
  );
}

/** The fetch-and-read pass for one URL, including the 304 retry. */
async function jobsFetchOnce(
  url: string,
  options: JobsFetchOptions,
  signal: AbortSignal,
): Promise<JobsFetchResult> {
  const headers: Record<string, string> = {
    'User-Agent': 'forge-llm-job',
    Accept: 'application/vnd.github+json',
  };
  const forceFresh = options.forceFresh === true;
  const cacheKey = options.cacheKeyPrefix ? `${options.cacheKeyPrefix}|${url}` : url;
  const cached = forceFresh ? undefined : options.etagCache.get(cacheKey);
  if (cached) headers['If-None-Match'] = cached.etag;

  // Gated at every hop, not only on `url` — see `fetchGated`.
  const { response, host } = await fetchGated(url, options.allowedHosts, headers, 'fetch', signal);

  if (response.status === 304) {
    if (cached && typeof cached.body === 'string') {
      return { body: cached.body, etag: cached.etag };
    }
    // A validator without its matching body cannot produce an observation.
    // Retry once unconditionally so every check sees a fresh payload.
    const freshHeaders = { ...headers };
    delete freshHeaders['If-None-Match'];
    const fresh = await fetchGated(url, options.allowedHosts, freshHeaders, 'fetch', signal);
    if (!fresh.response.ok) {
      throw new Error(
        `Forge: job fetch from ${fresh.host} failed with HTTP ${fresh.response.status}`,
      );
    }
    const freshBody = await readTextCapped(fresh.response, options.maxBytes ?? MAX_RESPONSE_BYTES);
    if (freshBody.truncated) {
      throw new Error(
        `Forge: job fetch response exceeded ${options.maxBytes ?? MAX_RESPONSE_BYTES} bytes`,
      );
    }
    const freshEtag = fresh.response.headers.get('ETag');
    if (freshEtag && !forceFresh)
      setEtagCacheEntry(options.etagCache, cacheKey, { etag: freshEtag, body: freshBody.text });
    return { body: freshBody.text, etag: freshEtag };
  }

  if (!response.ok) {
    throw new Error(`Forge: job fetch from ${host} failed with HTTP ${response.status}`);
  }

  const cappedBody = await readTextCapped(response, options.maxBytes ?? MAX_RESPONSE_BYTES);
  if (cappedBody.truncated) {
    throw new Error(
      `Forge: job fetch response exceeded ${options.maxBytes ?? MAX_RESPONSE_BYTES} bytes`,
    );
  }
  const body = cappedBody.text;
  const etag = response.headers.get('ETag');
  if (etag && !forceFresh) setEtagCacheEntry(options.etagCache, cacheKey, { etag, body });
  return { body, etag };
}

/** A release asset as the `llamacpp_update` action needs it. */
interface ReleaseAssetInfo {
  name: string;
  /** The release API digest, e.g. `sha256:<hex>`. */
  digest: string;
  /** The `github.com/.../releases/download/<tag>/<name>` URL. */
  downloadUrl: string;
}

/** A release fetched by tag, with its assets and the tag itself. */
export interface ReleaseByTag {
  tag: string;
  assets: ReleaseAssetInfo[];
}

/** One release as GitHub's API sends it, read by tag. Every field stays
 *  `unknown`: an error body (`{message}`) carries none of them, and each one is
 *  still read through a `typeof` check rather than trusted. */
const releaseByTagSchema = z
  .object({
    tag_name: z.unknown().optional(),
    assets: z
      .array(
        z
          .object({
            name: z.unknown().optional(),
            digest: z.unknown().optional(),
            browser_download_url: z.unknown().optional(),
          })
          .passthrough(),
      )
      .optional(),
    message: z.unknown().optional(),
  })
  .passthrough();

/**
 * Fetch a release BY TAG, fresh (no ETag), and return its tag and assets.
 * The `llamacpp_update` action uses this rather than the check's cached
 * observation: the digests it verifies a download against must be authoritative,
 * so it re-reads the release from the API each time it stages a build.
 */
export async function jobsFetchReleaseByTag(
  repo: string,
  tag: string,
  options: JobsFetchOptions,
): Promise<ReleaseByTag> {
  const url = `https://api.github.com/repos/${repo}/releases/tags/${tag}`;
  const result = await jobsFetch(url, { ...options, forceFresh: true });
  const checkedRelease = releaseByTagSchema.safeParse(parseJsonValue(result.body));
  if (!checkedRelease.success)
    throw new Error(
      `Forge: could not read release ${tag} for ${repo}: the response is not a release object`,
    );
  const release = checkedRelease.data;
  if (typeof release.tag_name !== 'string') {
    throw new Error(
      `Forge: could not read release ${tag} for ${repo}: ${
        typeof release.message === 'string' ? release.message : 'no tag_name in response'
      }`,
    );
  }
  const assets: ReleaseAssetInfo[] = (release.assets ?? [])
    .map((a) => ({
      name: typeof a.name === 'string' ? a.name : '',
      digest: typeof a.digest === 'string' ? a.digest : '',
      downloadUrl: typeof a.browser_download_url === 'string' ? a.browser_download_url : '',
    }))
    .filter((a) => a.name.length > 0);
  return { tag: release.tag_name, assets };
}

/**
 * Download a binary asset to disk, gated by `allowed_hosts` and following
 * redirects manually so the gate is re-checked at EVERY hop, not just the
 * initial URL. GitHub asset URLs (`github.com/.../releases/download/...`) 302
 * to a CDN (`release-assets.githubusercontent.com`), so a gate that only
 * checked the first host would let the body stream from an unlisted host.
 *
 * The body is streamed to `destPath` (never held in memory) and capped at
 * `maxBytes` so a runaway download cannot fill the disk. Returns the number of
 * bytes written.
 */
export interface JobsDownloadOptions {
  allowedHosts: readonly string[];
  /** Cap on total bytes downloaded. Defaults to 2 GiB. */
  maxBytes?: number;
}

const DEFAULT_MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;

export async function jobsDownloadBinary(
  url: string,
  destPath: string,
  options: JobsDownloadOptions,
): Promise<number> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
  // The response must START within the budget (across every redirect hop); the
  // body is then bounded by the stall limit, not by total time.
  const { response, host } = await withJobTimeout('download', FETCH_TIMEOUT_MS, (signal) =>
    fetchGated(url, options.allowedHosts, { 'User-Agent': 'forge-llm-job' }, 'download', signal),
  );
  if (!response.ok) {
    throw new Error(`Forge: job download from ${host} failed with HTTP ${response.status}`);
  }
  const body = response.body;
  if (!body) throw new Error(`Forge: job download from ${host} had no body`);
  return await streamBodyToFile(body, destPath, maxBytes, DOWNLOAD_STALL_TIMEOUT_MS);
}

/**
 * Stream a web `ReadableStream` body to a file, enforcing a byte cap and a
 * stall limit. The stall timer is armed before the first byte and rearmed by
 * every chunk (and by every `drain`, which is write-side backpressure rather
 * than a quiet server), so it fails a connection that stops sending without
 * limiting how long a healthy one may stream. It is cleared on every exit path,
 * including once the body has ended: from then on only the local file flush is
 * outstanding, and that reports failure through its own `error` event.
 */
async function streamBodyToFile(
  body: ReadableStream<Uint8Array>,
  destPath: string,
  maxBytes: number,
  stallMs: number,
): Promise<number> {
  // The assertion bridges the DOM-lib `ReadableStream` a fetch body carries to
  // Node's `Readable.fromWeb`: `tsconfig.json` (no DOM lib) reads it as a no-op,
  // `tsconfig.test.json` (lib DOM) needs it, so this file is exempted from
  // `no-unnecessary-type-assertion` in `eslint.config.mjs`.
  const nodeStream = Readable.fromWeb(body as unknown as Parameters<typeof Readable.fromWeb>[0]);
  const out = createWriteStream(destPath);
  let written = 0;
  await new Promise<void>((resolve, reject) => {
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const stopStall = (): void => {
      if (stallTimer !== undefined) {
        clearTimeout(stallTimer);
        stallTimer = undefined;
      }
    };
    const fail = (err: Error): void => {
      stopStall();
      // Destroying the Node stream cancels the web body, so the connection is
      // released rather than left streaming into a file nobody reads.
      nodeStream.destroy();
      out.destroy();
      reject(err);
    };
    const armStall = (): void => {
      stopStall();
      stallTimer = setTimeout(
        () => fail(new Error(`Forge: job download sent no data for ${stallMs} ms`)),
        stallMs,
      );
    };
    nodeStream.on('data', (chunk: Buffer) => {
      armStall();
      written += chunk.length;
      if (written > maxBytes) {
        fail(new Error(`Forge: job download exceeded ${maxBytes} bytes`));
        return;
      }
      if (!out.write(chunk)) nodeStream.pause();
    });
    out.on('drain', () => {
      armStall();
      nodeStream.resume();
    });
    nodeStream.on('end', () => {
      stopStall();
      out.end();
    });
    nodeStream.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
    out.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
    out.on('finish', () => {
      stopStall();
      resolve();
    });
    armStall();
  });
  return written;
}
