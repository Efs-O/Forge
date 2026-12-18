import type { SdcppImageBackendConfig } from '../../config/types';
import { localLlamaFetch } from '../../llm/localLlamaFetch';
import type { GpuInfo } from '../../system/systemProbes';
import { withDescribedCause } from '../../util/describeError';
import { mimeFromHeader } from '../imageTool';
import { MAX_GENERATED_IMAGE_BYTES } from './cloudImageBackend';
import { alternativeText, describeHttpFailure } from './sdcppErrors';
import type { SdServerHandle, SdcppFetch } from './sdcppImageBackend';
import { assertVramAvailable, type VramGateFreeing } from './sdcppVramGate';
import { abortableSleep } from '../../util/abortableSleep';
import { z } from 'zod';
import { readResponseJson } from '../../util/jsonInput';
import { parseExternalValue } from '../toolErrorText';

/** Owns the asynchronous `sdcpp/v1/img_gen` reference-conditioned job loop: submit, poll, and fetch. The synchronous endpoints do not provide equivalent reference conditioning. */

/**
 * Job contract observed on build 929. Unknown fields are tolerated, not assumed.
 * Every field the server may fill in is `.nullable()` as well as optional: this
 * server writes `null` for the slots a job has not filled yet (`result` is the
 * one that was measured, see below), and `exactOptional()` alone refuses null
 * while accepting absence — which is how a healthy job read as a parse failure.
 */
export const jobSubmissionSchema = z.object({
  id: z.string().nullable().exactOptional(),
  poll_url: z.string().nullable().exactOptional(),
  status: z.string().nullable().exactOptional(),
});

export const jobStatusSchema = z.object({
  status: z.string().nullable().exactOptional(),
  error: z.string().nullable().exactOptional(),
  queue_position: z.number().nullable().exactOptional(),
  // Measured 2026-12-14 against sd-server build 929 (`.forge/tmp/fix-b-pollcapture-1.log`):
  // every poll while the job is `queued` or `generating` carries `"result": null`, and only
  // the completed body carries the object. `exactOptional()` accepts the key being ABSENT,
  // not null, so the first poll threw — and the throw was worded as a missing argument.
  result: z
    .object({
      images: z.unknown().exactOptional(),
      output_format: z.string().exactOptional(),
    })
    .nullable()
    .exactOptional(),
});

type JobStatus = z.infer<typeof jobStatusSchema>;

export interface SdcppImageJobRequest {
  backend: SdcppImageBackendConfig;
  server: SdServerHandle;
  prompt: string;
  width: number;
  height: number;
  seed: number;
  /** Base64 PNGs from `prepareReferences`. Empty array = plain render. */
  referenceImages: readonly string[];
  alternatives: readonly string[];
  signal?: AbortSignal;
  fetchImpl?: SdcppFetch;
  /** Injectable VRAM probe for the spawn gate, as on the sync path. */
  probe?: () => Promise<GpuInfo[]>;
  /**
   * F-22/L1-b (2026-12-18): free on refusal, then re-gate — the same seam the
   * sync path carries, so the job path's refusal answers for the free it ran.
   * Absent = check only, exactly the old behaviour.
   */
  freeing?: VramGateFreeing;
  /** Poll cadence override; tests use a small value, production uses the default. */
  pollIntervalMs?: number;
}

export interface SdcppJobResult {
  bytes: Buffer;
  mime: string;
  width: number;
  height: number;
  seed: number;
  /** Seconds spent in the job loop, for the timing the plan promises to log. */
  seconds: number;
  jobId: string;
}

const TERMINAL_FAILURE = new Set(['failed', 'error', 'cancelled', 'canceled']);
const SUCCESS = 'completed';

/**
 * Poll cadence. Measured: a warm 768x768 job takes 66-72 s, so a finer interval
 * buys nothing and every poll is a request through the shared local agent.
 */
const JOB_POLL_INTERVAL_MS = 3_000;

async function pollSdcppJobStatus(
  request: SdcppImageJobRequest,
  endpoint: string,
  fetchImpl: SdcppFetch,
  signal: AbortSignal,
  pollPath: string,
  jobId: string,
  onStatus: (status: JobStatus) => void,
): Promise<void> {
  const { backend, server } = request;
  const pollIntervalMs = request.pollIntervalMs ?? JOB_POLL_INTERVAL_MS;
  for (;;) {
    await abortableSleep(pollIntervalMs, signal);
    signal.throwIfAborted();
    const polled = await fetchImpl(`${server.baseUrl()}${pollPath}`, {
      method: 'GET',
      signal,
    });
    if (!polled.ok) {
      throw new Error(await describeHttpFailure(backend, polled, request.alternatives, pollPath));
    }
    const status = parseExternalValue(
      jobStatusSchema,
      await readResponseJson(polled),
      'the image server job-status response',
    );
    onStatus(status);
    const state = String(status.status ?? '').toLowerCase();
    if (TERMINAL_FAILURE.has(state)) {
      throw new Error(
        `${backend.name}: the ${endpoint} job ${jobId} ${state}` +
          `${status.error ? `: ${String(status.error).slice(0, 400)}` : ''}. See the ` +
          `"Forge - image server" output channel, or use ` +
          `${alternativeText(request.alternatives)}.`,
      );
    }
    if (state === SUCCESS || status.result) return;
  }
}

function decodeSdcppJobResult(
  request: SdcppImageJobRequest,
  jobId: string,
  last: JobStatus,
  startedAt: number,
): SdcppJobResult {
  const { backend } = request;
  const encoded = firstImageBase64(last.result?.images);
  if (!encoded) {
    throw new Error(
      `${backend.name}: sd-server reported job ${jobId} complete but put no image in ` +
        `result.images[0]. Check the "Forge - image server" output channel, or use ` +
        `${alternativeText(request.alternatives)}.`,
    );
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > MAX_GENERATED_IMAGE_BYTES) {
    throw new Error(
      `${backend.name}: image is ${bytes.length.toLocaleString()} bytes, over the cap.`,
    );
  }
  const mime = mimeFromHeader(bytes);
  if (!mime) {
    throw new Error(
      `${backend.name}: sd-server returned data that is not a PNG, JPEG, GIF, BMP or WebP image.`,
    );
  }
  return {
    bytes,
    mime,
    width: request.width,
    height: request.height,
    seed: request.seed,
    seconds: (Date.now() - startedAt) / 1000,
    jobId,
  };
}

/** Bounds spawn, submit, polls, and waits with one request timeout, and holds one `withActivity` for the whole job so idle shutdown cannot stop it mid-render. Aborting the HTTP request does not cancel the render; the owned server is stopped by the caller. */
export async function runSdcppImageJob(request: SdcppImageJobRequest): Promise<SdcppJobResult> {
  const { backend, server } = request;
  const fetchImpl: SdcppFetch = request.fetchImpl ?? localLlamaFetch;
  const endpoint = '/sdcpp/v1/img_gen';
  const startedAt = Date.now();
  const turnSignal = request.signal;
  const timeoutSignal = AbortSignal.timeout(backend.request_timeout_ms);
  const signal = turnSignal ? AbortSignal.any([turnSignal, timeoutSignal]) : timeoutSignal;
  // Out here so the timeout sentence can say how far the job got.
  let jobId = 'not yet submitted';
  let last: JobStatus | undefined;

  try {
    await server.withActivity(
      async () => {
        const response = await fetchImpl(`${server.baseUrl()}${endpoint}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            prompt: request.prompt,
            negative_prompt: '',
            width: request.width,
            height: request.height,
            steps: backend.defaults.steps,
            cfg_scale: backend.defaults.cfg_scale,
            seed: request.seed,
            ...(request.referenceImages.length > 0
              ? { ref_images: [...request.referenceImages] }
              : {}),
          }),
          signal,
        });
        if (response.status !== 202) {
          throw new Error(
            await describeHttpFailure(backend, response, request.alternatives, endpoint),
          );
        }
        const submission = parseExternalValue(
          jobSubmissionSchema,
          await readResponseJson(response),
          'the image server job-submission response',
        );
        const pollPath = submission.poll_url;
        jobId = submission.id ?? pollPath ?? 'unknown';
        if (!pollPath) {
          throw new Error(
            `${backend.name}: sd-server accepted ${endpoint} with 202 but returned no poll_url, so ` +
              `Forge cannot follow the job (it was ${jobId}). Check the "Forge - image server" ` +
              `output channel, or use ${alternativeText(request.alternatives)}.`,
          );
        }
        await pollSdcppJobStatus(
          request,
          endpoint,
          fetchImpl,
          signal,
          pollPath,
          jobId,
          (status) => {
            last = status;
          },
        );
      },
      // The VRAM gate belongs to the spawn, exactly as on the sync path: models
      // load lazily, so gating a spawn gates the first request, and gating an
      // adopter would refuse the VRAM the other window's owned server already
      // holds.
      {
        beforeSpawn: () =>
          assertVramAvailable({
            backend,
            alternatives: request.alternatives,
            ...(request.probe ? { probe: request.probe } : {}),
            ...(request.freeing ? { freeing: request.freeing } : {}),
          }),
      },
    );
  } catch (error) {
    // Outside the activity, as on the sync path, so a cancel during spawn,
    // submit, a wait or a poll all reach the same stop rule.
    if (turnSignal?.aborted) throw await abortAndDescribe(request, error);
    if (timeoutSignal.aborted) throw jobTimeoutError(request, endpoint, jobId, last);
    throw withDescribedCause(error);
  }
  // Unreachable unless the loop returned without a status; kept so `last` narrows.
  if (!last) throw jobTimeoutError(request, endpoint, jobId, last);
  return decodeSdcppJobResult(request, jobId, last, startedAt);
}

/** `result.images` is `[{ b64_json, index }]` on build 929; tolerate a bare string. */
export function firstImageBase64(images: unknown): string | undefined {
  if (!Array.isArray(images) || images.length === 0) return undefined;
  const first = images[0];
  if (typeof first === 'string') return first || undefined;
  if (first && typeof first === 'object') {
    const b64 = 'b64_json' in first ? first.b64_json : undefined;
    const base64 = 'base64' in first ? first.base64 : undefined;
    const value = b64 ?? base64;
    return typeof value === 'string' && value ? value : undefined;
  }
  return undefined;
}

/**
 * The shipped abort rule, identical to the sync path (A12): dropping the HTTP
 * connection does not cancel a render, so the owned server has to be stopped —
 * and only under the `lastUsedAt` rule, which `stopAfterAbort()` owns. The
 * sentence it returns is reported so the user knows whether the card is free.
 */
async function abortAndDescribe(request: SdcppImageJobRequest, cause: unknown): Promise<Error> {
  try {
    const note = await request.server.stopAfterAbort();
    return new Error(
      `${request.backend.name}: the turn was cancelled while ` +
        `${request.prompt.slice(0, 60) || 'a render'} was rendering. ${note}`,
      { cause },
    );
  } catch (cleanupError) {
    return new AggregateError(
      [cause, cleanupError],
      `generate_image: ${request.backend.name} render was cancelled and stopping the server failed too.`,
    );
  }
}

/** A16 is deferred: the job is not cancelled, so the sentence must say it may still hold the GPU. */
function jobTimeoutError(
  request: SdcppImageJobRequest,
  endpoint: string,
  jobId: string,
  last: JobStatus | undefined,
): Error {
  const { backend } = request;
  return new Error(
    `${backend.name}: the ${endpoint} job ${jobId} did not finish within request_timeout_ms ` +
      `(${backend.request_timeout_ms.toLocaleString()} ms); its last state was ` +
      `"${last?.status ?? 'unknown'}". The job may still be running on the GPU, so a second ` +
      `request can queue behind it — retry later, ask for a smaller size, or use ` +
      `${alternativeText(request.alternatives)}.`,
  );
}

/**
 * Interruptible sleep. A turn abort has to land during the wait, not only
 * between polls, or cancelling a 70 s render feels dead for up to the poll
 * interval.
 */
