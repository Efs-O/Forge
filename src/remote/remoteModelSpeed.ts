import type { LatestRequestMemory, LatestServerRequest } from '../sessions/latestRequestStats';

interface ModelSpeedSnapshot {
  model: string;
  /** When the measured request was sent, ISO time. */
  sentAt: string;
  predictedPerSecond: number;
  /** Undefined when the request processed no prompt tokens, so there is no prompt rate. */
  promptPerSecond: number | undefined;
  predictedN: number;
  promptN: number;
}

export type ModelSpeedReading =
  | { kind: 'measured'; snapshot: ModelSpeedSnapshot }
  | { kind: 'unavailable'; reason: string };

/**
 * Reads the speed of the newest finished request for a model from the in-memory request memory
 * that `RemoteRuntime` feeds from the capture bus. Rates are derived from the reported counts and
 * times. Nothing is read from disk or contacted over HTTP, and a refusal always names the reason
 * it has no reading.
 *
 * The memory is keyed by the resolved target model, but a chat stores whatever name it was
 * given, which may be an alias. `baseModelName` maps the chat's name to that key first; pass the
 * same resolution `modelForGpuGate` uses (alias expansion, then `@profile` folding).
 */
export function createRemoteModelSpeedReader(
  memory: LatestRequestMemory,
  baseModelName: (modelName: string) => string,
): (modelName: string) => Promise<ModelSpeedReading> {
  return async (modelName) => {
    const result = memory.latest(baseModelName(modelName));
    if (result.kind === 'none') return { kind: 'unavailable', reason: NONE_REASON[result.reason] };
    return { kind: 'measured', snapshot: snapshotOf(modelName, result.request) };
  };
}

const NONE_REASON: Record<'no-finished-request' | 'no-engine-timings', string> = {
  'no-finished-request': 'no finished request for this model in this window since it started',
  'no-engine-timings':
    'the newest finished request reported no engine timings (a cloud or non-llama engine, or no decode time)',
};

function snapshotOf(model: string, request: LatestServerRequest): ModelSpeedSnapshot {
  return {
    model,
    sentAt: new Date(request.sentAtMs).toISOString(),
    predictedPerSecond: (request.predictedN * 1_000) / request.predictedMs,
    promptPerSecond:
      request.promptMs > 0 ? (request.promptN * 1_000) / request.promptMs : undefined,
    predictedN: request.predictedN,
    promptN: request.promptN,
  };
}
