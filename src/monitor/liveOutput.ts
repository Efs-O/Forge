import type { RequestOutputEvent } from '../sessions/requestStats';
import { CHARS_PER_TOKEN } from '../util/contextBudget';

/** The window a speed is read over: three of the page's 1 s ticks, so bursts are smoothed
 *  and a stall still shows within seconds. */
const WINDOW_MS = 3_000;
/** A rate is never divided over less than this, so the first burst does not read huge. */
const MIN_SPAN_MS = 1_000;
/** A request silent this long is dropped, so one that never reports its end cannot leak. */
const SILENT_DROP_MS = 60_000;

/** The live speed of one model: its running requests' estimated tokens per second, the
 *  estimated tokens they have produced, and how many requests are running. */
export interface LiveSpeed {
  tokPerSec: number;
  generated: number;
  running: number;
}

interface Sample {
  at: number;
  chars: number;
}

interface RequestTrack {
  model: string;
  firstAt: number;
  lastAt: number;
  /** Characters streamed over the whole request, for the `generated` figure. */
  chars: number;
  /** Output inside the sliding window only. */
  samples: Sample[];
}

export interface LiveOutput {
  /** One streamed chunk, or a request's end (`done`). */
  record(event: RequestOutputEvent): void;
  /** The model's live speed, or undefined when none of its requests is running. */
  speed(model: string): LiveSpeed | undefined;
  /** When the model last streamed text, kept after its request ends. */
  lastOutputAt(model: string): number | undefined;
  /** Forget every request and every timestamp. */
  reset(): void;
}

/**
 * Live speed from streamed output, for the Monitor. Providers send usage only when a reply
 * ends, so the tokens here are an ESTIMATE: characters over `CHARS_PER_TOKEN`. A request
 * is running while it has not ended and streamed inside the window. It holds no module
 * state: the clock is injected, so a test drives it with fake timers.
 */
export function createLiveOutput(now: () => number): LiveOutput {
  const requests = new Map<symbol, RequestTrack>();
  const lastOutput = new Map<string, number>();

  /** Drop the requests silent for a minute, and every sample older than the window. */
  const prune = (at: number): void => {
    for (const [request, track] of requests) {
      if (at - track.lastAt > SILENT_DROP_MS) {
        requests.delete(request);
        continue;
      }
      track.samples = track.samples.filter((sample) => at - sample.at <= WINDOW_MS);
    }
  };

  /** A request that streamed inside the window is running; `prune` has already run. */
  const runningOf = (model: string): RequestTrack[] =>
    [...requests.values()].filter((track) => track.model === model && track.samples.length > 0);

  return {
    record: (event) => {
      if (event.done) {
        requests.delete(event.request);
        return;
      }
      if (event.chars <= 0) return;
      const at = now();
      prune(at);
      const track = requests.get(event.request) ?? {
        model: event.model,
        firstAt: at,
        lastAt: at,
        chars: 0,
        samples: [],
      };
      track.lastAt = at;
      track.chars += event.chars;
      track.samples.push({ at, chars: event.chars });
      requests.set(event.request, track);
      lastOutput.set(event.model, at);
    },
    speed: (model) => {
      const at = now();
      prune(at);
      const running = runningOf(model);
      if (running.length === 0) return undefined;
      let tokPerSec = 0;
      let chars = 0;
      for (const track of running) {
        const windowChars = track.samples.reduce((total, sample) => total + sample.chars, 0);
        const span = Math.max(MIN_SPAN_MS, Math.min(WINDOW_MS, at - track.firstAt)) / 1000;
        tokPerSec += windowChars / CHARS_PER_TOKEN / span;
        chars += track.chars;
      }
      return {
        tokPerSec,
        generated: Math.round(chars / CHARS_PER_TOKEN),
        running: running.length,
      };
    },
    lastOutputAt: (model) => lastOutput.get(model),
    reset: () => {
      requests.clear();
      lastOutput.clear();
    },
  };
}
