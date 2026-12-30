import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  downloadTelegramAttachment,
  downloadTelegramAttachmentToFile,
  TelegramDownloadTooLargeError,
} from '../../src/remote/TelegramDownloads';
import { remoteAttachmentKindCapBytes } from '../../src/remote/RemoteAttachmentStore';
import type { RemoteInboundAttachment } from '../../src/remote/types';

/**
 * B3 of the 2026-12-30 audit fixes: every download carries two bounds a plain
 * `arrayBuffer()` had neither — Telegram's 20 MB bot limit, checked on the size
 * the update reported before `getFile` is even called, and the byte cap the
 * store enforces for the kind, checked mid-stream so an oversized body is
 * refused before it is buffered. Plus the 60 s deadline that abandons a stalled
 * connection instead of hanging the turn.
 */

const MiB = 1024 * 1024;
const tempDirs: string[] = [];

afterEach(async () => {
  for (const directory of tempDirs.splice(0)) {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

function attachment(name: string, mediaType: string, fileSize?: number): RemoteInboundAttachment {
  return {
    name,
    mediaType,
    providerFileId: 'file-1',
    ...(fileSize === undefined ? {} : { fileSize }),
  };
}

/** A response body handing out `count` chunks of `size` bytes, recording how
 *  many the consumer actually pulled, so "refused before buffering it all" is
 *  observable and not a claim. */
function bodyOf(
  count: number,
  size: number,
  pulled: { count: number },
  cancelled?: { count: number },
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= count) {
        controller.close();
        return;
      }
      index += 1;
      pulled.count += 1;
      controller.enqueue(new Uint8Array(size).fill(index));
    },
    cancel() {
      if (cancelled) cancelled.count += 1;
    },
  });
}

function deps(
  fetchImpl: typeof fetch,
  extra: { deadlineMs?: number } = {},
): {
  getFileCalls: string[];
  dependencies: {
    call: (method: string, body: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
    fetchImpl: typeof fetch;
    token: string;
    deadlineMs?: number;
  };
} {
  const getFileCalls: string[] = [];
  return {
    getFileCalls,
    dependencies: {
      call: async (_method: string, body: Record<string, unknown>) => {
        getFileCalls.push(String(body.file_id));
        return { file_path: 'documents/file.bin' };
      },
      fetchImpl,
      token: 'secret-token',
      ...extra,
    },
  };
}

/** The refusal a stalled download gives: it never resolves, so only the abort
 *  can end it. */
const hangingFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
  const signal = init?.signal;
  if (signal?.aborted) throw new Error('The operation was aborted');
  return new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(new Error('The operation was aborted')), {
      once: true,
    });
  });
}) as typeof fetch;

describe('Telegram download bounds', () => {
  it('maps each kind to the cap the store enforces', () => {
    expect(remoteAttachmentKindCapBytes('report.pdf', 'application/pdf')).toBe(10 * MiB);
    expect(remoteAttachmentKindCapBytes('clip.mp3', 'audio/mpeg')).toBe(20 * MiB);
    expect(remoteAttachmentKindCapBytes('voice.oga', 'application/octet-stream')).toBe(20 * MiB);
    expect(remoteAttachmentKindCapBytes('photo.png', 'image/png')).toBe(10 * MiB);
    expect(remoteAttachmentKindCapBytes('notes.txt', 'text/plain')).toBe(2 * MiB);
    // A kind the store does not limit at all: the download falls back to
    // Telegram's own limit, which the caller applies.
    expect(remoteAttachmentKindCapBytes('archive.zip', 'application/zip')).toBeUndefined();
  });

  it('refuses a file over Telegram 20 MB before getFile, naming its size', async () => {
    const { getFileCalls, dependencies } = deps(
      (async () => new Response(new Uint8Array(16))) as typeof fetch,
    );
    const failure = await downloadTelegramAttachment(
      attachment('big.bin', 'application/octet-stream', 20 * MiB + 1),
      dependencies,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toContain('Telegram bots can download files up to 20 MB');
    expect(String(failure)).toContain('this one is 21 MB');
    // The size came from the update: the API call was never made.
    expect(getFileCalls).toEqual([]);
  });

  it('fetches a file of exactly 20 MB', async () => {
    const { getFileCalls, dependencies } = deps(
      (async () => new Response(new Uint8Array(16))) as typeof fetch,
    );
    const result = await downloadTelegramAttachment(
      attachment('archive.zip', 'application/zip', 20 * MiB),
      dependencies,
    );
    expect(getFileCalls).toEqual(['file-1']);
    expect(result.data).toBeDefined();
  });

  it('refuses a text body past the store 2 MiB cap before buffering it all', async () => {
    const pulled = { count: 0 };
    const { dependencies } = deps(
      (async () => new Response(bodyOf(5, MiB, pulled))) as typeof fetch,
    );
    const failure = await downloadTelegramAttachment(
      attachment('notes.txt', 'text/plain'),
      dependencies,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(TelegramDownloadTooLargeError);
    expect(String(failure)).toContain('notes.txt exceeds its 2 MiB limit');
    // The cap is 2 MiB: chunk 3 pushes past it, so chunks 4 and 5 were never
    // pulled — the body was refused mid-stream, not after `arrayBuffer()`.
    expect(pulled.count).toBeGreaterThanOrEqual(3);
    expect(pulled.count).toBeLessThan(5);
  });

  /**
   * The reader holds the lock, so cancelling through `response.body` rejected
   * with "ReadableStream is locked" and was swallowed: an oversized download
   * never released its connection. The cancel now goes through the reader.
   */
  it('cancels the stream through the reader when a body is refused mid-read', async () => {
    const pulled = { count: 0 };
    const cancelled = { count: 0 };
    const { dependencies } = deps(
      (async () => new Response(bodyOf(5, MiB, pulled, cancelled))) as typeof fetch,
    );
    const failure = await downloadTelegramAttachment(
      attachment('notes.txt', 'text/plain'),
      dependencies,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(TelegramDownloadTooLargeError);
    expect(cancelled.count).toBe(1);
  });

  it('accepts a body of exactly the cap', async () => {
    const { dependencies } = deps(
      (async () => new Response(bodyOf(2, MiB, { count: 0 }))) as typeof fetch,
    );
    const result = await downloadTelegramAttachment(
      attachment('notes.txt', 'text/plain'),
      dependencies,
    );
    expect(result.data).toBeDefined();
  });

  it('aborts a download that does not finish within the deadline', async () => {
    const { dependencies } = deps(hangingFetch, { deadlineMs: 2_000 });
    const failure = await downloadTelegramAttachment(
      attachment('clip.mp3', 'audio/mpeg'),
      dependencies,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toContain('did not finish within');
    expect(String(failure)).not.toContain('The operation was aborted');
  });

  /**
   * A stall mid-read: the stream is errored by the aborted signal, exactly as an
   * aborted fetch errors it, so the pending read rejects. The cancel that
   * follows must not replace the deadline message with the stream's own error.
   */
  it('reports the deadline, not the abort, when a stalled read is abandoned', async () => {
    const pulled = { count: 0 };
    const { dependencies } = deps(
      (async (_url: string | URL | Request, init?: RequestInit) => {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulled.count === 0) {
              pulled.count += 1;
              controller.enqueue(new Uint8Array(MiB));
              return;
            }
            // Never resolves and never closes: the connection stalls.
            return new Promise<void>((_resolve, reject) => {
              init?.signal?.addEventListener(
                'abort',
                () => reject(new Error('The operation was aborted')),
                { once: true },
              );
            });
          },
        });
        return new Response(stream);
      }) as typeof fetch,
      { deadlineMs: 500 },
    );
    const failure = await downloadTelegramAttachment(
      attachment('notes.txt', 'text/plain'),
      dependencies,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    // The first chunk landed, so the deadline stopped a read that was running.
    expect(pulled.count).toBe(1);
    expect(String(failure)).toContain('did not finish within');
    expect(String(failure)).not.toContain('The operation was aborted');
  });

  it('downloads a reply that carries no body at all', async () => {
    const { dependencies } = deps((async () => new Response(null)) as typeof fetch);
    const result = await downloadTelegramAttachment(
      attachment('notes.txt', 'text/plain'),
      dependencies,
    );
    expect(result.data).toBeDefined();
  });

  /**
   * A body-less reply buffers through `arrayBuffer()`, which used to sit outside
   * the deadline mapping: a stall there surfaced a raw TimeoutError.
   */
  it('maps a stalled body-less reply to the deadline message', async () => {
    const { dependencies } = deps(
      (async (_url: string | URL | Request, init?: RequestInit) => {
        const response = new Response(null);
        response.arrayBuffer = () =>
          new Promise<ArrayBuffer>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(new Error('The operation was aborted')),
              { once: true },
            );
          });
        return response;
      }) as typeof fetch,
      { deadlineMs: 500 },
    );
    const failure = await downloadTelegramAttachment(
      attachment('notes.txt', 'text/plain'),
      dependencies,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(String(failure)).toContain('did not finish within');
    expect(String(failure)).not.toContain('The operation was aborted');
  });

  it('propagates a caller abort instead of the deadline message', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-telegram-abort-'));
    tempDirs.push(directory);
    const { dependencies } = deps(hangingFetch, { deadlineMs: 60_000 });
    const controller = new AbortController();
    const pending = downloadTelegramAttachmentToFile(
      'file-1',
      path.join(directory, 'voice.bin'),
      controller.signal,
      10 * MiB,
      dependencies,
    );
    // The abort lands while the file id is still being fetched, so the stub's
    // entry check and its listener cover both orderings.
    controller.abort();
    const failure = await pending.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(String(failure)).not.toContain('did not finish within');
  });

  it('writes the bytes and reports the count, and refuses an over-cap body without writing', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-telegram-tofile-'));
    tempDirs.push(directory);
    const target = path.join(directory, 'voice.bin');
    const { dependencies } = deps(
      (async () => new Response(bodyOf(1, 64, { count: 0 }))) as typeof fetch,
    );
    const result = await downloadTelegramAttachmentToFile(
      'file-1',
      target,
      undefined,
      1024,
      dependencies,
    );
    expect(result.bytes).toBe(64);
    expect(result.mediaType).toBe('application/octet-stream');
    expect((await fs.stat(target)).size).toBe(64);

    const bigTarget = path.join(directory, 'big.bin');
    const pulled = { count: 0 };
    const capped = deps((async () => new Response(bodyOf(5, MiB, pulled))) as typeof fetch);
    const failure = await downloadTelegramAttachmentToFile(
      'file-1',
      bigTarget,
      undefined,
      2 * MiB,
      capped.dependencies,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(TelegramDownloadTooLargeError);
    expect(String(failure)).toContain('exceeds its 2 MiB limit');
    expect(pulled.count).toBeLessThan(5);
    // Refused mid-stream: nothing was written to the target at all.
    await expect(fs.stat(bigTarget)).rejects.toThrow();
  });
});
