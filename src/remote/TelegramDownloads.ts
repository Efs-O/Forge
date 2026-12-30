import * as fsp from 'fs/promises';
import { z } from 'zod';
import { isTextMediaType, mediaTypeForPath } from './TelegramInboundMapping';
import { remoteAttachmentKindCapBytes } from './RemoteAttachmentStore';
import type { RemoteInboundAttachment } from './types';

type TelegramCall = (
  method: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<unknown>;
type Fetch = typeof fetch;

interface TelegramDownloadDependencies {
  call: TelegramCall;
  fetchImpl: Fetch;
  token: string;
  /** Test seam: the download deadline, so a test never waits out the 60 s. */
  deadlineMs?: number | undefined;
}

const TelegramFileSchema = z.object({ file_path: z.string().min(1) });

/** The limit Telegram puts on what a bot can download through `getFile`. */
export const TELEGRAM_MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
/** A download that has not landed its bytes in this long is abandoned. */
const DOWNLOAD_DEADLINE_MS = 60_000;

/** A body past the cap for its kind, refused while it is still streaming. */
export class TelegramDownloadTooLargeError extends Error {}

/** The sender-facing refusal for a file Telegram says no bot can download. */
export function telegramOverSizeMessage(fileSize: number): string {
  const megabytes = Math.ceil(fileSize / (1024 * 1024));
  return `Telegram bots can download files up to 20 MB; this one is ${String(megabytes)} MB`;
}

function tooLargeError(maxBytes: number, name: string | undefined): TelegramDownloadTooLargeError {
  const megabytes = Math.ceil(maxBytes / (1024 * 1024));
  const subject = name ?? 'Telegram file';
  return new TelegramDownloadTooLargeError(`${subject} exceeds its ${String(megabytes)} MiB limit`);
}

function deadlineError(deadlineMs: number): Error {
  const seconds = Math.max(1, Math.round(deadlineMs / 1000));
  return new Error(`Telegram file download did not finish within ${String(seconds)} seconds.`);
}

/**
 * The deadline's own message when the deadline is what stopped the read, and
 * the caller's error otherwise. Every read path goes through it, so a stalled
 * download never surfaces a raw abort to the sender.
 */
function deadlineOrOriginal(
  err: unknown,
  deadline: AbortSignal,
  callerSignal: AbortSignal | undefined,
  deadlineMs: number,
): unknown {
  return deadline.aborted && !callerSignal?.aborted ? deadlineError(deadlineMs) : err;
}

/**
 * Fetch one file path from Telegram's servers with two bounds a plain
 * `arrayBuffer()` has neither: a deadline, so a stalled connection is abandoned
 * instead of hanging the turn, and a byte cap, so an oversized body is refused
 * mid-stream instead of buffered whole and rejected after the fact.
 */
async function fetchTelegramFile(request: {
  url: string;
  maxBytes: number;
  /** Names the oversize error after the file when the caller knows it. */
  name?: string | undefined;
  callerSignal?: AbortSignal | undefined;
  deadlineMs: number;
  fetchImpl: Fetch;
}): Promise<Buffer> {
  const deadline = AbortSignal.timeout(request.deadlineMs);
  const signal = request.callerSignal
    ? AbortSignal.any([request.callerSignal, deadline])
    : deadline;
  let response: Response;
  try {
    response = await request.fetchImpl(request.url, { signal });
  } catch (err) {
    throw deadlineOrOriginal(err, deadline, request.callerSignal, request.deadlineMs);
  }
  if (!response.ok) throw new Error(`Telegram file download HTTP ${response.status}.`);
  if (!response.body) {
    // A reply with no stream to read (a stubbed fetch): the cap is checked
    // once, after the buffer exists, because nothing can be refused mid-read.
    // The deadline maps here too: a stalled `arrayBuffer()` must not surface a
    // raw abort to the sender.
    try {
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > request.maxBytes) throw tooLargeError(request.maxBytes, request.name);
      return bytes;
    } catch (err) {
      throw deadlineOrOriginal(err, deadline, request.callerSignal, request.deadlineMs);
    }
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  // Taken before the try so the catch can cancel through the reader: the reader
  // holds the lock, and `response.body.cancel()` rejects while it holds it.
  const reader = response.body.getReader();
  try {
    // Read with a reader rather than `Readable.fromWeb`: the body's type is the
    // DOM lib's under the test config and Node's under the extension build, and
    // bridging the two needs an exemption this file does not need here.
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
      if (total > request.maxBytes) throw tooLargeError(request.maxBytes, request.name);
    }
  } catch (err) {
    // Release the connection before the error travels: an abandoned stream
    // would otherwise hold it until garbage collection notices. The cancel goes
    // through the reader, which holds the lock. A cancel that rejects is
    // absorbed because the error the caller must see is `err`: when an aborted
    // deadline has already errored the stream there is nothing left for the
    // source to release, and `cancel()` then rejects with that same error.
    await reader.cancel().catch(() => undefined);
    throw deadlineOrOriginal(err, deadline, request.callerSignal, request.deadlineMs);
  }
  return Buffer.concat(chunks);
}

export async function downloadTelegramAttachment(
  attachment: RemoteInboundAttachment,
  dependencies: TelegramDownloadDependencies,
): Promise<RemoteInboundAttachment> {
  if (!attachment.providerFileId) throw new Error('Telegram attachment has no file id.');
  // Telegram's own limit, checked on the size the update reported: a 25 MB
  // file would be fetched whole and rejected by the store minutes later.
  if (attachment.fileSize !== undefined && attachment.fileSize > TELEGRAM_MAX_DOWNLOAD_BYTES)
    throw new Error(telegramOverSizeMessage(attachment.fileSize));
  const file = TelegramFileSchema.parse(
    await dependencies.call('getFile', { file_id: attachment.providerFileId }),
  );
  const bytes = await fetchTelegramFile({
    url: `https://api.telegram.org/file/bot${dependencies.token}/${file.file_path}`,
    maxBytes:
      remoteAttachmentKindCapBytes(attachment.name, attachment.mediaType) ??
      TELEGRAM_MAX_DOWNLOAD_BYTES,
    name: attachment.name,
    deadlineMs: dependencies.deadlineMs ?? DOWNLOAD_DEADLINE_MS,
    fetchImpl: dependencies.fetchImpl,
  });
  return {
    ...attachment,
    // Decode only text. Binary attachments stay lossless as base64.
    data: isTextMediaType(attachment.mediaType) ? bytes.toString('utf8') : bytes.toString('base64'),
  };
}

export async function downloadTelegramAttachmentToFile(
  providerFileId: string,
  targetPath: string,
  signal: AbortSignal | undefined,
  maxBytes: number | undefined,
  dependencies: TelegramDownloadDependencies,
): Promise<{ bytes: number; mediaType: string }> {
  const file = TelegramFileSchema.parse(
    await dependencies.call('getFile', { file_id: providerFileId }, signal),
  );
  const bytes = await fetchTelegramFile({
    url: `https://api.telegram.org/file/bot${dependencies.token}/${file.file_path}`,
    maxBytes: maxBytes ?? TELEGRAM_MAX_DOWNLOAD_BYTES,
    callerSignal: signal,
    deadlineMs: dependencies.deadlineMs ?? DOWNLOAD_DEADLINE_MS,
    fetchImpl: dependencies.fetchImpl,
  });
  await fsp.writeFile(targetPath, bytes);
  return { bytes: bytes.length, mediaType: mediaTypeForPath(file.file_path) };
}
