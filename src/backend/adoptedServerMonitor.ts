import { parseLlamaSlots } from '../monitor/llamaServerStats';
import { readResponseJson } from '../tools/jsonInput';
import { logDetachedRejection } from '../util/detachedPromise';

/** Poll adopted servers: two `/health` misses indicate death; `/slots` can stall during prefill. */

const POLL_INTERVAL_MS = 5000;
const PROBE_TIMEOUT_MS = 3000;
/** Consecutive `/health` misses that mean the server is gone rather than busy. */
const HEALTH_FAILURES_BEFORE_LOSS = 2;

export interface AdoptedMonitorOptions {
  baseUrl: string;
  /** Appends a line to the server output channel. */
  log: (line: string) => void;
  /** The server missed `/health` twice in a row: treat the backend as gone. */
  onLost: () => void;
  /** Injected for tests; the host's own `fetch` otherwise. */
  fetchImpl?: typeof fetch;
  /** Overridable for tests; `POLL_INTERVAL_MS` otherwise. */
  pollIntervalMs?: number;
  /** Overridable for tests; `PROBE_TIMEOUT_MS` otherwise. */
  probeTimeoutMs?: number;
  /** Overridable for tests; `HEALTH_FAILURES_BEFORE_LOSS` otherwise. */
  healthFailuresBeforeLoss?: number;
}

export function startAdoptedServerMonitor(
  options: AdoptedMonitorOptions,
): ReturnType<typeof setInterval> {
  const probeFetch = options.fetchImpl ?? globalThis.fetch;
  const probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  const failuresBeforeLoss = options.healthFailuresBeforeLoss ?? HEALTH_FAILURES_BEFORE_LOSS;
  const intervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  let healthMisses = 0;
  let lost = false;
  /** One check at a time: `/health` then `/slots` can take up to two probe
   *  timeouts, which is longer than the poll interval on a busy server, and
   *  stacking checks would only add load to the server being checked. */
  let checking = false;
  const probe = (path: string): Promise<Response> =>
    probeFetch(`${options.baseUrl}${path}`, { signal: AbortSignal.timeout(probeTimeoutMs) });
  const stamp = (): string => new Date().toLocaleTimeString();

  const check = async (): Promise<void> => {
    if (lost || checking) return;
    checking = true;
    try {
      // `/health` first and on its own: a refused or timing-out `/slots` must
      // not be able to speak for the server's liveness.
      let healthError = '';
      try {
        const healthRes = await probe('/health');
        if (!healthRes.ok) healthError = `HTTP ${healthRes.status}`;
      } catch (err) {
        healthError = err instanceof Error ? err.message : String(err);
      }
      // `/slots` is read for the slot and context line the owner watches. A
      // server that is mid-prefill does not answer it, and that is said as
      // busy rather than as a death.
      let slotsPart = `slots: busy, no answer within ${probeTimeoutMs} ms`;
      let ctx = '';
      try {
        const slotsRes = await probe('/slots');
        if (slotsRes.ok) {
          const stats = parseLlamaSlots(await readResponseJson(slotsRes));
          slotsPart = stats?.total ? `slots: ${stats.active}/${stats.total} active` : '';
          const first = stats?.slots[0];
          ctx = first ? `${first.used ?? 0}/${first.size ?? '?'} ctx` : '';
        } else if (slotsRes.status === 501 || slotsRes.status === 404) {
          // A server run with --no-slots never offers this endpoint: say
          // nothing about slots, as before, rather than a 501 every 5 s.
          slotsPart = '';
          ctx = '';
        } else {
          slotsPart = `slots: HTTP ${slotsRes.status}`;
        }
      } catch {
        // Cannot matter: a server that is mid-prefill, refusing or timing out on
        // `/slots` is what the busy line above already says, and only `/health`
        // decides liveness, so this catch cannot change the verdict.
      }
      if (!healthError) {
        healthMisses = 0;
        options.log(
          [`[${stamp()}] llama-server healthy`, slotsPart, ctx].filter(Boolean).join(' | '),
        );
        return;
      }
      healthMisses += 1;
      if (healthMisses < failuresBeforeLoss) {
        options.log(
          `[${stamp()}] llama-server /health did not answer (${healthError}); ` +
            'checking again before calling it gone.',
        );
        return;
      }
      lost = true;
      options.log(`\n[${stamp()}] llama-server stopped or unreachable.`);
      options.onLost();
    } finally {
      checking = false;
    }
  };

  return setInterval(
    () => logDetachedRejection(check(), 'backend: check an adopted server'),
    intervalMs,
  );
}
