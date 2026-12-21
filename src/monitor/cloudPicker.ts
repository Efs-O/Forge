/**
 * The Monitor's cloud memory with its expiry clock: `CloudState` (the 15-minute entries,
 * their request windows and day figures) plus one timer for the earliest expiry, so the
 * picker drops an entry on time without a capture. `monitorPollers.ts` decides what the
 * picker shows; this file only keeps the entries and says when one has expired.
 */
import type { RequestCapture } from '../sessions/requestStats';
import { createCloudState, type CloudBlock, type CloudDayBase } from './cloudState';

export interface CloudPickerOptions {
  now: () => number;
  dayOf: (epochMs: number) => string;
  /** Today's session-log tally for one model (see `CloudState`). */
  readDayBase: (model: string) => CloudDayBase;
  /** Whether the poller is running: the expiry timer is armed only while it is. */
  isActive: () => boolean;
  /** Called once an entry's time is up, before the next expiry is armed. */
  onExpire: () => void;
}

export interface CloudPicker {
  /** Record a finished request for a cloud model; an `ok` one extends its entry. */
  record(capture: RequestCapture, model: string): boolean;
  liveModels(): string[];
  block(model: string, provider: string, chatsRunning: number): CloudBlock | undefined;
  clear(model: string): void;
  /** Arm the timer for the earliest live entry (the poller started). */
  start(): void;
  /** Clear the expiry timer (the poller stopped). */
  stop(): void;
  /** Stop, then drop every entry (the panel is disposed). */
  dispose(): void;
}

export function createCloudPicker(options: CloudPickerOptions): CloudPicker {
  const cloud = createCloudState({
    now: options.now,
    dayOf: options.dayOf,
    readDayBase: options.readDayBase,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stop = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  /** One timer for the earliest expiry. Re-armed after every recorded request and after
   *  each expiry; a stopped poller arms nothing. */
  const arm = (): void => {
    stop();
    if (!options.isActive()) return;
    const at = cloud.nextExpiryAt();
    if (at === undefined) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        options.onExpire();
        arm();
      },
      Math.max(0, at - options.now()),
    );
  };

  return {
    record(capture, model) {
      if (!cloud.record(capture, model)) return false;
      arm();
      return true;
    },
    liveModels: () => cloud.liveModels(),
    block: (model, provider, chatsRunning) => cloud.block(model, provider, chatsRunning),
    clear: (model) => cloud.clear(model),
    start: arm,
    stop,
    dispose() {
      stop();
      cloud.dispose();
    },
  };
}
