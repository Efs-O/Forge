import { z } from 'zod';
import { errorCode } from '../util/errorCode';
import { readResponseJson } from '../util/jsonInput';
import { StrataStatusSchema } from './strataStatus';

export type ExternalModelResidencyProbeResult =
  | { state: 'connection-refused' | 'stale-claim' | 'unloaded' | 'unknown' }
  | { state: 'loaded'; matchesModel: boolean };

export type ExternalResidency = 'unknown' | 'loaded' | 'unloaded';

/** Keep uncertain endpoints eligible for the existing unload and busy checks. */
export function freeDecisionResidency(
  result: ExternalModelResidencyProbeResult,
): ExternalResidency {
  return result.state === 'connection-refused' || result.state === 'unloaded'
    ? 'unloaded'
    : 'unknown';
}

/** Map a probe to selector state; undefined leaves an unknown result unchanged. */
export function selectorResidency(
  result: ExternalModelResidencyProbeResult,
): ExternalResidency | undefined {
  if (result.state === 'unknown') return undefined;
  return result.state === 'loaded' && result.matchesModel ? 'loaded' : 'unloaded';
}

const ModelsSchema = z.object({
  data: z.array(
    z.object({
      id: z.string().optional(),
      status: z.object({ value: z.enum(['loaded', 'unloaded']) }),
    }),
  ),
});

const ResidencyStatusSchema = z.object({
  service: z.string().optional(),
  model: StrataStatusSchema.shape.model.optional(),
  loaded: z.boolean().optional(),
});

type JsonReadResult = { state: 'ok'; body: unknown } | { state: 'connection-refused' | 'unknown' };

export interface ExternalResidencyCandidate {
  name: string;
  endpoint: string;
  apiKeySecret?: string | undefined;
}

export interface ExternalResidencyEndpointResult {
  names: string[];
  result: ExternalModelResidencyProbeResult;
}

/** Read only confirmed model state; these endpoints never cause a model load. */
export async function probeExternalModelResidency(
  endpoint: string,
  modelId: string | undefined,
  token: string | undefined,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ExternalModelResidencyProbeResult> {
  const base = endpoint.replace(/\/+$/, '');
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  const models = await readJson(`${base}/v1/models`, headers, fetchImpl, undefined, signal);
  if (models.state !== 'ok') return models;

  const parsedModels = ModelsSchema.safeParse(models.body);
  if (!parsedModels.success) return { state: 'unknown' };
  const loaded = parsedModels.data.data.filter((entry) => entry.status.value === 'loaded');
  if (loaded.length) {
    return {
      state: 'loaded',
      matchesModel: loaded.some(
        (entry) =>
          (modelId !== undefined && entry.id === modelId) ||
          (parsedModels.data.data.length === 1 && entry.id === undefined),
      ),
    };
  }

  const status = await readJson(`${base}/v1/status`, headers, fetchImpl, undefined, signal);
  if (status.state !== 'ok') return status;
  const parsedStatus = ResidencyStatusSchema.safeParse(status.body);
  if (!parsedStatus.success) return { state: 'unknown' };
  if (
    parsedStatus.data.service === 'strata' &&
    parsedStatus.data.model !== undefined &&
    parsedStatus.data.loaded === true
  ) {
    return { state: 'stale-claim' };
  }
  return { state: 'unloaded' };
}

/**
 * Which model ids the server at `endpoint` says it serves, loaded or not, or
 * `undefined` when it cannot be told: a refused connection, a non-200 response,
 * a body that does not parse, or an entry with no id. Strata lists every model it
 * can serve with a `status`. Its `/v1/status` answers `{service, model, loaded}`,
 * so the fallback covers a server that will not say which model it will load
 * next. Lean's `/v1/status` sends `{busy, generated, slots}` instead: it parses
 * (every key is optional) and names no model, so it yields no id here and
 * `unloaded` in `probeExternalModelResidency`. Used to tell WHICH managed entry a
 * reachable endpoint belongs to, not merely whether something is up.
 */
export async function readServedModelIds(
  endpoint: string,
  token: string | undefined,
  fetchImpl: typeof fetch,
): Promise<string[] | undefined> {
  const base = endpoint.replace(/\/+$/, '');
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  const models = await readJson(`${base}/v1/models`, headers, fetchImpl);
  if (models.state === 'ok') {
    const parsed = ModelsSchema.safeParse(models.body);
    if (parsed.success) {
      const ids = parsed.data.data
        .map((entry) => entry.id)
        .filter((id): id is string => id !== undefined);
      if (ids.length) return ids;
    }
  }
  const status = await readJson(`${base}/v1/status`, headers, fetchImpl);
  if (status.state !== 'ok') return undefined;
  const parsedStatus = ResidencyStatusSchema.safeParse(status.body);
  if (!parsedStatus.success) return undefined;
  const claimed = parsedStatus.data.model;
  return typeof claimed === 'string' && claimed.length > 0 ? [claimed] : undefined;
}

/** Probe distinct managed endpoints in parallel, using the first entry's credentials.
 *  `signal` cuts every pending read short; an aborted read reads `unknown`. */
export async function probeExternalResidencyEndpoints(
  candidates: readonly ExternalResidencyCandidate[],
  secret: (key: string) => Promise<string | undefined>,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ExternalResidencyEndpointResult[]> {
  const endpoints = new Map<
    string,
    Omit<ExternalResidencyEndpointResult, 'result'> & {
      endpoint: string;
      apiKeySecret?: string | undefined;
    }
  >();
  for (const candidate of candidates) {
    const endpoint = candidate.endpoint.replace(/\/+$/, '');
    const group = endpoints.get(endpoint);
    if (group) {
      group.names.push(candidate.name);
    } else {
      endpoints.set(endpoint, {
        endpoint,
        names: [candidate.name],
        apiKeySecret: candidate.apiKeySecret,
      });
    }
  }

  return Promise.all(
    [...endpoints.values()].map(async (group) => {
      try {
        const token = group.apiKeySecret ? await secret(group.apiKeySecret) : undefined;
        return {
          names: group.names,
          result: await probeExternalModelResidency(
            group.endpoint,
            undefined,
            token,
            fetchImpl,
            signal,
          ),
        };
      } catch {
        return { names: group.names, result: { state: 'unknown' as const } };
      }
    }),
  );
}

async function readJson(
  url: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  timeoutMs = 2_000,
  signal?: AbortSignal,
): Promise<JsonReadResult> {
  let response: Response;
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    return isConnectionRefused(error) ? { state: 'connection-refused' } : { state: 'unknown' };
  }
  if (response.status !== 200) return { state: 'unknown' };
  try {
    return { state: 'ok', body: await readResponseJson(response) };
  } catch {
    return { state: 'unknown' };
  }
}

/** Strata's `/metrics`: an `engine` object, with `batch_slots` when it runs several chats. */
const StrataPlacesSchema = z.object({
  engine: z.object({ batch_slots: z.number().int().nonnegative().optional() }),
});

/** llama.cpp's `/props`: `total_slots` is the number of chats it serves at once. */
const LlamaPropsPlacesSchema = z.object({ total_slots: z.number().int().positive() });

/**
 * How many chats the server at `endpoint` runs at once, read from the server itself:
 * `GET /metrics` (Strata: `engine.batch_slots`, or 1 when `engine` is there with no
 * positive `batch_slots`), then `GET /props` (llama.cpp: `total_slots`). Undefined
 * when neither answers in that shape within 2 s in total; the caller then applies no
 * limit. Read-only, and it never loads or starts anything.
 */
export async function readServerPlaces(
  endpoint: string,
  token: string | undefined,
  fetchImpl: typeof fetch,
): Promise<number | undefined> {
  const base = endpoint.replace(/\/+$/, '');
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  const started = Date.now();
  const metrics = await readJson(`${base}/metrics`, headers, fetchImpl);
  if (metrics.state === 'ok') {
    const parsed = StrataPlacesSchema.safeParse(metrics.body);
    if (parsed.success) {
      const slots = parsed.data.engine.batch_slots;
      return slots !== undefined && slots > 0 ? slots : 1;
    }
  }
  const remaining = Math.max(1, 2_000 - (Date.now() - started));
  const props = await readJson(`${base}/props`, headers, fetchImpl, remaining);
  if (props.state !== 'ok') return undefined;
  const parsedProps = LlamaPropsPlacesSchema.safeParse(props.body);
  return parsedProps.success ? parsedProps.data.total_slots : undefined;
}

export function isConnectionRefused(error: unknown): boolean {
  return error instanceof Error && errorCode(error.cause) === 'ECONNREFUSED';
}
