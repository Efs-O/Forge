import type * as vscode from 'vscode';
import type { CloudImageBackendConfig } from '../../config/types';
import { resolveCloudRequestTarget } from '../../llm/CloudRequestResolver';
import type { WebFetchDependencies } from '../fetchTool';
import { mimeFromHeader } from '../imageTool';
import { guardedFetchResource } from '../renderHtml/previewFetch';
import { z } from 'zod';
import { readResponseJson } from '../../util/jsonInput';

/** Generous: a 2k render from a busy provider has been seen past a minute. */
const GENERATION_TIMEOUT_MS = 180_000;
/** Above any real single render; stops a misbehaving URL filling the disk. */
export const MAX_GENERATED_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_ERROR_BODY_CHARS = 400;

export interface GeneratedImage {
  bytes: Buffer;
  mime: string;
  /** The provider's rewritten prompt, when it returns one (OpenAI does). */
  revisedPrompt?: string;
}

export interface CloudImageRequest {
  /** Narrowed to the cloud half of the union: `generateImageTool` dispatches on
   *  `provider`, so an `sdcpp` entry never reaches this function. */
  backend: CloudImageBackendConfig;
  prompt: string;
  secrets: vscode.SecretStorage | undefined;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  webFetchDependencies?: WebFetchDependencies;
}

/** `POST /v1/images/generations`, narrowed to the fields the tool reads. */
export const imagesResponseSchema = z.object({
  data: z
    .array(
      z.object({
        url: z.string().exactOptional(),
        b64_json: z.string().exactOptional(),
        revised_prompt: z.string().exactOptional(),
      }),
    )
    .exactOptional(),
});

/** Requests one image without `response_format`; accepts either base64 or URL results and fetches temporary URLs immediately. */
export async function generateCloudImage(request: CloudImageRequest): Promise<GeneratedImage> {
  const { backend, prompt } = request;
  const fetchImpl = request.fetchImpl ?? fetch;
  const signal = withTimeout(request.signal);
  // The same resolver chat uses, so a backend authenticates exactly like a
  // chat model on the same provider.
  const { baseUrl, apiKey } = await resolveCloudRequestTarget(
    {
      name: `image backend "${backend.name}"`,
      provider: backend.provider,
      ...(backend.api_key_secret ? { api_key_secret: backend.api_key_secret } : {}),
      ...(backend.endpoint ? { endpoint: backend.endpoint } : {}),
    },
    request.secrets,
    // `image`: the desktop's cloud relay forwards chat only, so a remote window
    // is told that rather than sent to a chat endpoint that cannot render.
    request.signal,
    'image',
    // No pool: this request names an image backend, not a config model, and the
    // object carries no `unload_path`, so there is no managed server to free the
    // local models for.
    undefined,
  );

  const response = await fetchImpl(`${baseUrl}/v1/images/generations`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: backend.model, prompt, n: 1 }),
    signal,
  });
  if (!response.ok) {
    throw new Error(await describeHttpFailure(backend, response));
  }

  const parsed = imagesResponseSchema.safeParse(await readResponseJson(response));
  const first = parsed.success ? parsed.data.data?.[0] : undefined;
  let bytes: Buffer;
  if (first?.b64_json) {
    bytes = Buffer.from(first.b64_json, 'base64');
  } else if (first?.url) {
    bytes = await downloadImage(first.url, request.webFetchDependencies, signal);
  } else {
    throw new Error(
      `${backend.name}: the provider answered 200 but returned no image (no url or b64_json).`,
    );
  }

  if (bytes.length > MAX_GENERATED_IMAGE_BYTES) {
    throw new Error(
      `${backend.name}: image is ${bytes.length.toLocaleString()} bytes, over the cap.`,
    );
  }
  const mime = mimeFromHeader(bytes);
  if (!mime) {
    throw new Error(
      `${backend.name}: the returned data is not a PNG, JPEG, GIF, BMP or WebP image.`,
    );
  }
  return { bytes, mime, ...(first.revised_prompt ? { revisedPrompt: first.revised_prompt } : {}) };
}

async function downloadImage(
  url: string,
  dependencies: WebFetchDependencies | undefined,
  signal: AbortSignal,
): Promise<Buffer> {
  const response = await guardedFetchResource(
    url,
    {
      method: 'GET',
      maxBytes: MAX_GENERATED_IMAGE_BYTES,
      httpsOnly: true,
      signal,
    },
    dependencies,
  );
  if (response.status < 200 || response.status >= 300) {
    throw new Error(
      `the image was generated but its download failed (HTTP ${response.status}); the temporary URL may have expired.`,
    );
  }
  return response.body;
}

async function describeHttpFailure(
  backend: CloudImageBackendConfig,
  response: Response,
): Promise<string> {
  const detail = (await response.text().catch(() => '')).slice(0, MAX_ERROR_BODY_CHARS);
  const prefix = `${backend.name}: HTTP ${response.status}${detail ? `: ${detail}` : ''}`;
  if (response.status === 401 || response.status === 403) {
    const fix = `Set the key with "Forge: Set Cloud Provider Token" (key: ${backend.api_key_secret ?? 'unset'}).`;
    return `${prefix} — the provider rejected the credentials. ${fix}`;
  }
  if (response.status === 404 || response.status === 400) {
    return `${prefix} — check that model "${backend.model}" is an image-generation model this account can use.`;
  }
  if (response.status === 429) {
    return `${prefix} — rate limited or out of credit. Wait, or pick another backend.`;
  }
  return prefix;
}

function withTimeout(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(GENERATION_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
