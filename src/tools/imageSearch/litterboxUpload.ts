/** Temporarily hosts a local image for URL-only providers; callers must sniff magic bytes because Litterbox does not validate content. */

import { mimeFromHeader } from '../imageTool';

const LITTERBOX_ENDPOINT = 'https://litterbox.catbox.moe/resources/internals/api.php';
/** Lifetime requested per upload. Callers cache the URL for less than this. */
const LITTERBOX_LIFETIME = '1h';
export const LITTERBOX_UPLOAD_TIMEOUT_MS = 30_000;

const LITTERBOX_URL = /^https:\/\/litter\.catbox\.moe\/\S+$/u;

export interface LitterboxUploadRequest {
  bytes: Uint8Array;
  filename: string;
  mime: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export async function uploadTemporaryImage(request: LitterboxUploadRequest): Promise<string> {
  if (!mimeFromHeader(request.bytes)) {
    throw new Error(
      `Litterbox upload refused: "${request.filename}" is not a PNG, JPEG, GIF, BMP or WebP image.`,
    );
  }
  const form = new FormData();
  form.append('reqtype', 'fileupload');
  form.append('time', LITTERBOX_LIFETIME);
  const { buffer, byteOffset, byteLength } = request.bytes;
  const bytes =
    buffer instanceof ArrayBuffer
      ? new Uint8Array(buffer, byteOffset, byteLength)
      : new Uint8Array(request.bytes);
  form.append('fileToUpload', new Blob([bytes], { type: request.mime }), request.filename);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LITTERBOX_UPLOAD_TIMEOUT_MS);
  const signal = request.signal
    ? AbortSignal.any([request.signal, controller.signal])
    : controller.signal;
  let response: Response;
  let body: string;
  try {
    response = await (request.fetchImpl ?? fetch)(LITTERBOX_ENDPOINT, {
      method: 'POST',
      body: form,
      signal,
    });
    // The success body is the bare URL as text; failures are text or HTML.
    body = (await response.text()).trim();
  } catch (err) {
    if (controller.signal.aborted && !request.signal?.aborted) {
      throw new Error(
        `Litterbox upload timed out after ${Math.round(LITTERBOX_UPLOAD_TIMEOUT_MS / 1000)} s.`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw new Error(`Litterbox upload failed: HTTP ${response.status} — ${body.slice(0, 200)}`);
  }
  if (!LITTERBOX_URL.test(body)) {
    throw new Error(`Litterbox upload returned no file URL: ${body.slice(0, 200)}`);
  }
  return body;
}
