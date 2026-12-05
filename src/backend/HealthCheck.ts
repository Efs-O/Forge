import type { ChildProcess } from 'child_process';
import { z } from 'zod';
import { readResponseJson } from '../tools/jsonInput';
import { logDetachedRejection } from '../util/detachedPromise';

/** Single non-retrying probe — true if the server is already up on this URL. */
export async function probeHealthy(baseUrl: string): Promise<boolean> {
  return (await probeHttp(baseUrl)).ok;
}

export interface HttpProbeResult {
  reachable: boolean;
  ok: boolean;
  status?: number;
  statusText?: string;
}

/**
 * Probe the endpoint while preserving the distinction between an unreachable
 * port and a reachable HTTP service that is not llama-server.
 */
export async function probeHttp(baseUrl: string): Promise<HttpProbeResult> {
  try {
    const res = await fetch(`${baseUrl}/v1/models`, { signal: AbortSignal.timeout(2000) });
    return { reachable: true, ok: res.ok, status: res.status, statusText: res.statusText };
  } catch {
    return { reachable: false, ok: false };
  }
}

/** `GET /v1/models`, narrowed to the one field this probe reads. */
export const servedModelsSchema = z.object({
  data: z.array(z.object({ id: z.string().exactOptional() })).exactOptional(),
});

/** `GET /props`, narrowed to the two fields this probe reads. */
export const servedPropsSchema = z.object({
  model_path: z.string().exactOptional(),
  default_generation_settings: z.object({ model: z.string().exactOptional() }).exactOptional(),
});

/**
 * Best-effort identification of the model a running server is serving, so a
 * window can refuse to adopt a port that holds a DIFFERENT model than requested.
 * llama-server (launched without --alias) reports the `-m` path as
 * `/v1/models` data[0].id; `/props` exposes `model_path` as a fallback.
 * Returns null when neither endpoint yields an identifier.
 */
export async function probeServedModel(baseUrl: string): Promise<string | null> {
  try {
    const res = await fetch(`${baseUrl}/v1/models`, { signal: AbortSignal.timeout(2000) });
    if (res.ok) {
      const body = servedModelsSchema.parse(await readResponseJson(res));
      const id = body.data?.[0]?.id;
      if (id) return id;
    }
  } catch {
    // Cannot matter: a probe of one endpoint only, and /props below is the
    // documented fallback, so a server that never offers /v1/models is expected
    // to land here; the second probe's answer, or null, is what this returns.
  }
  try {
    const res = await fetch(`${baseUrl}/props`, { signal: AbortSignal.timeout(2000) });
    if (res.ok) {
      const body = servedPropsSchema.parse(await readResponseJson(res));
      return body.model_path ?? body.default_generation_settings?.model ?? null;
    }
  } catch {
    // Cannot matter for the caller: both probes failed or offered no identifier,
    // and returning null is the documented "no identifier" answer; the caller
    // decides whether that is a problem and says so in its own words.
  }
  return null;
}

export interface HealthCheckOptions {
  baseUrl: string;
  intervalMs?: number;
  timeoutMs?: number;
}

export type HealthCheckResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'timeout' | 'process_exit' | 'process_error' | 'error' | 'aborted';
      message: string;
    };

/**
 * Polls GET /v1/models until the server responds 200 or a limit is reached.
 * Watches proc exit so we fail fast instead of waiting out the full timeout.
 */
export async function waitForHealthy(
  opts: HealthCheckOptions,
  proc?: ChildProcess,
  signal?: AbortSignal,
): Promise<HealthCheckResult> {
  const { baseUrl, intervalMs = 1000, timeoutMs = 120_000 } = opts;
  const url = `${baseUrl}/v1/models`;
  const deadline = Date.now() + timeoutMs;

  // An already-aborted signal will never fire its listener again, so without
  // this the poll ran the FULL timeout against a caller that had already given
  // up. Reached for real from `ensureOllamaReady`: an abort during one launch
  // candidate breaks out of the candidate loop and then calls this a final time
  // on the same dead signal, costing 10 s of dead polling and reporting "did not
  // become reachable" to a user who had pressed Stop.
  //
  // `reason: 'aborted'` is a discriminated outcome, not a message string: the
  // message is user-facing text and callers must branch on the reason.
  if (signal?.aborted) return { ok: false, reason: 'aborted', message: 'Aborted' };

  return new Promise<HealthCheckResult>((resolve) => {
    let settled = false;
    let abortListener: (() => void) | undefined;
    let inFlight = false;
    let probeController: AbortController | undefined;
    const onExit = (code: number | null): void => {
      done({
        ok: false,
        reason: 'process_exit',
        message: `llama-server exited with code ${code}`,
      });
    };
    const onError = (err: Error): void => {
      done({ ok: false, reason: 'process_error', message: err.message });
    };

    function done(result: HealthCheckResult): void {
      if (settled) return;
      settled = true;
      clearInterval(ticker);
      probeController?.abort();
      if (proc) {
        proc.removeListener('exit', onExit);
        proc.removeListener('error', onError);
      }
      if (signal && abortListener) signal.removeEventListener('abort', abortListener);
      resolve(result);
    }

    // Fail immediately if the process exits before we get healthy.
    if (proc) {
      proc.once('exit', onExit);
      proc.once('error', onError);
    }

    if (signal) {
      abortListener = (): void => {
        done({ ok: false, reason: 'aborted', message: 'Aborted' });
      };
      signal.addEventListener('abort', abortListener, { once: true });
    }

    const probe = async (): Promise<void> => {
      if (settled || inFlight) return;
      if (Date.now() >= deadline) {
        done({
          ok: false,
          reason: 'timeout',
          message: `No response from ${url} after ${timeoutMs}ms`,
        });
        return;
      }
      inFlight = true;
      probeController = new AbortController();
      try {
        const signals = [probeController.signal, AbortSignal.timeout(2000)];
        if (signal) signals.push(signal);
        const res = await fetch(url, { signal: AbortSignal.any(signals) });
        if (res.ok) done({ ok: true });
        else if (res.status >= 400 && res.status < 500) {
          done({
            ok: false,
            reason: 'error',
            message: `${url} returned HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`,
          });
        }
      } catch {
        // Cannot matter: this is a readiness poll, and "not ready yet" is the
        // answer it is waiting for; the next tick asks again, and the timeout
        // tail reports the server that never became ready.
      } finally {
        inFlight = false;
        probeController = undefined;
      }
    };

    const ticker = setInterval(() => {
      logDetachedRejection(probe(), 'backend: run a health probe');
    }, intervalMs);
    logDetachedRejection(probe(), 'backend: run a health probe');
  });
}
