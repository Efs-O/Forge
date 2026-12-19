/**
 * One SerpApi GET, shared by every reverse-image engine (Google Lens, Yandex).
 * Engines differ in parameters and response shape, never in transport or in
 * how SerpApi reports a failure.
 */

import { parseJsonValue } from '../../util/jsonInput';

const SERPAPI_ENDPOINT = 'https://serpapi.com/search.json';
export const SERPAPI_TIMEOUT_MS = 90_000;

export type SerpApiResponse = Record<string, unknown>;

export interface SerpApiRequestOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export async function serpApiGet(
  params: Record<string, string>,
  options: SerpApiRequestOptions = {},
): Promise<SerpApiResponse> {
  const query = new URLSearchParams(params);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SERPAPI_TIMEOUT_MS);
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  let response: Response;
  let text: string;
  try {
    response = await (options.fetchImpl ?? fetch)(`${SERPAPI_ENDPOINT}?${query}`, {
      headers: { Accept: 'application/json' },
      signal,
    });
    text = await response.text();
  } catch (err) {
    if (controller.signal.aborted && !options.signal?.aborted) {
      throw new Error(
        `SerpApi request timed out after ${Math.round(SERPAPI_TIMEOUT_MS / 1000)} s.`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
  let data: unknown;
  try {
    data = parseJsonValue(text);
  } catch {
    throw new Error(`SerpApi returned HTTP ${response.status} and no JSON: ${text.slice(0, 200)}`);
  }
  // SerpApi puts the reason in `error` for both 4xx (bad key: 401) and quota
  // exhaustion; surface it verbatim — it names the fix.
  const error = isRecord(data) && typeof data['error'] === 'string' ? data['error'] : undefined;
  const successfulSearchWithError =
    response.ok &&
    isRecord(data) &&
    isRecord(data['search_metadata']) &&
    data['search_metadata']['status'] === 'Success' &&
    typeof data['error'] === 'string';
  if (error && !successfulSearchWithError) throw new Error(`SerpApi: ${error}`);
  if (!response.ok || !isRecord(data)) {
    throw new Error(`SerpApi search failed: HTTP ${response.status} — ${text.slice(0, 200)}`);
  }
  return data;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function httpsUrl(value: unknown): string | undefined {
  const url = str(value);
  return /^https:\/\/\S+$/u.test(url) ? url : undefined;
}
