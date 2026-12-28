import type { SlotStats } from './monitorTypes';
import { readResponseJson } from '../util/jsonInput';

export function parseLlamaSlots(value: unknown): SlotStats | undefined {
  if (!Array.isArray(value)) return undefined;
  const slots = value.filter(
    (slot): slot is Record<string, unknown> => !!slot && typeof slot === 'object',
  );
  return {
    active: slots.filter(isProcessing).length,
    total: slots.length,
    slots: slots.map((slot, index) => ({
      id: finite(slot.id) ?? index,
      state: isProcessing(slot) ? 'processing' : 'idle',
      used: finite(slot.n_past) ?? finite(slot.n_prompt_tokens),
      size: finite(slot.n_ctx),
      decoded: decodedCount(slot),
    })),
  };
}

/** Both llama-server reply shapes: `is_processing` (newer) and the numeric `state` (older). */
function isProcessing(slot: Record<string, unknown>): boolean {
  return slot.is_processing === true || slot.state === 1;
}

/** Tokens generated for the slot's current task: `next_token[0].n_decoded` (an array, or the
 *  single object some builds send), else a top-level `n_decoded`, else null. */
function decodedCount(slot: Record<string, unknown>): number | null {
  const next = slot.next_token;
  const first: unknown = Array.isArray(next) ? next[0] : next;
  const nested = isRecord(first) ? finite(first.n_decoded) : null;
  return nested ?? finite(slot.n_decoded);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}

export function parseLlamaPrometheus(text: string): Record<string, number> {
  const wanted = new Set([
    'llamacpp:prompt_tokens_seconds',
    'llamacpp:predicted_tokens_seconds',
    'llamacpp:requests_processing',
    'llamacpp:requests_deferred',
  ]);
  const values: Record<string, number> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^([^\s{]+)\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)(?:\s|$)/.exec(line);
    if (match && wanted.has(match[1])) values[match[1]] = Number(match[2]);
  }
  return values;
}

export async function readLlamaStats(
  baseUrl: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<{ slots?: SlotStats; metrics?: Record<string, number>; error?: string }> {
  const result: { slots?: SlotStats; metrics?: Record<string, number>; error?: string } = {};
  const slotsResponse = await fetchImpl(`${baseUrl}/slots`, { signal: requestSignal(signal) });
  if (slotsResponse.ok) {
    const slots = parseLlamaSlots(await readResponseJson(slotsResponse));
    if (slots) result.slots = slots;
  } else if (slotsResponse.status !== 404 && slotsResponse.status !== 501)
    result.error = `/slots answered HTTP ${slotsResponse.status}`;
  const metricsResponse = await fetchImpl(`${baseUrl}/metrics`, { signal: requestSignal(signal) });
  if (metricsResponse.ok) result.metrics = parseLlamaPrometheus(await metricsResponse.text());
  else if (metricsResponse.status === 404)
    result.error = result.error ?? "Speed needs llama-server's --metrics flag.";
  else result.error = result.error ?? `/metrics answered HTTP ${metricsResponse.status}`;
  return result;
}

function requestSignal(parent: AbortSignal): AbortSignal {
  return AbortSignal.any([parent, AbortSignal.timeout(2000)]);
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
