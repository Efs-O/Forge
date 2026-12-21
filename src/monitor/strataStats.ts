import { z } from 'zod';
import type { MetricsDocument } from './monitorTypes';
import { readResponseJson } from '../util/jsonInput';

/**
 * Strata's `GET /metrics` document: the keys the Monitor page names, checked at
 * the type each one carries, plus `catchall` so every other key still travels
 * to the page untouched (the pass-through is the contract).
 */
export const metricsDocumentSchema = z
  .object({
    engine: z.record(z.string(), z.unknown()).exactOptional(),
    live: z.record(z.string(), z.unknown()).exactOptional(),
    requests: z.array(z.unknown()).exactOptional(),
    requests_kept: z.number().exactOptional(),
    conversation_cache: z.record(z.string(), z.unknown()).nullable().exactOptional(),
    totals: z.record(z.string(), z.unknown()).exactOptional(),
    monitor_totals: z.record(z.string(), z.unknown()).exactOptional(),
    monitor_totals_reset: z.boolean().exactOptional(),
    hardware: z.record(z.string(), z.unknown()).exactOptional(),
    hardware_static: z.record(z.string(), z.unknown()).exactOptional(),
    history: z.record(z.string(), z.unknown()).exactOptional(),
    time: z.number().exactOptional(),
    // Strata sends null until its first Forge stats poll lands, and again once that reply is 60 s old.
    forge: z.record(z.string(), z.unknown()).nullable().exactOptional(),
    ups: z.record(z.string(), z.unknown()).nullable().exactOptional(),
    error: z.string().exactOptional(),
    clear_error: z.string().exactOptional(),
  })
  .catchall(z.unknown());

/**
 * Strata's `GET /metrics`, passed through whole.
 *
 * The Monitor panel *is* Strata's Monitor page, so it reads Strata's document: every
 * top-level key (`engine`, `live`, `requests`, `conversation_cache`, `totals`,
 * `monitor_totals`, `hardware`, `hardware_static`, `history`, `forge`, `ups`) goes to the
 * webview untouched rather than being narrowed to the handful of `live` fields an earlier
 * version kept.
 */
export async function readStrataMetrics(
  endpoint: string,
  secret: string | undefined,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<MetricsDocument> {
  const response = await fetchImpl(`${new URL(endpoint).origin}/metrics?requests=all`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
    headers: {
      Accept: 'application/json',
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
    },
  });
  if (!response.ok) return { error: `/metrics answered HTTP ${response.status}` };
  const parsed = metricsDocumentSchema.safeParse(await readResponseJson(response));
  if (!parsed.success) {
    return { error: '/metrics answered something other than a metrics document' };
  }
  // A null `forge` is dropped, so the Monitor fills in Forge's own stats as for a missing one.
  const { forge, ...rest } = parsed.data;
  return forge ? { ...rest, forge } : rest;
}

/**
 * Strata's `POST metrics/reset`, which is what Strata's own Clear button sends
 * (`serve/web/app.js`, our patch db4d3018c: "Monitor Clear resets the Monitor totals").
 * The totals the page shows are the server's, so only the server can start them again.
 */
export async function resetStrataMetrics(
  endpoint: string,
  secret: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const response = await fetchImpl(`${new URL(endpoint).origin}/metrics/reset`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
      },
      body: '{}',
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 200);
      return {
        ok: false,
        message: `The server answered ${response.status}${detail ? `: ${detail}` : ''}`,
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}
