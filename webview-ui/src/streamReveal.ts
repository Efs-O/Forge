/**
 * Display-only smoothing for streamed chat text.
 *
 * The reducer always appends tokens in full, so the stored transcript, copy,
 * search and export never see the delay. This module sits between arrival and
 * display: incoming text joins a per-conversation queue, and each animation
 * frame reveals a few characters, so engine bursts (a drafter accepting
 * several tokens per step) read as flowing prose instead of clumps.
 *
 * The reveal rate per frame is `max(1, ceil(max(base, queue / 8)))`, where
 * `base` is the measured average arrival rate per frame - the backlog term
 * keeps the display never more than about 8 frames behind, and the base keeps
 * a slow stream flowing at its own pace. Everything that ends or interrupts a
 * bubble - turn end, a tool row, a replaced message, a hidden tab, reduced
 * motion - flushes the queue in one step.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { Action, State } from './appState';
import type { AppMessage } from './messageOps';
import { resolveConvId } from './reducerActionHelpers';
import { reducer } from './reducer';

/** The reveal rate never trails the arrival rate by more than this many frames. */
const REVEAL_BACKLOG_DIVISOR = 8;
/** Characters per frame used until recent arrivals give a measurable rate. */
const REVEAL_FALLBACK_CHARS_PER_FRAME = 4;
/** The window of recent arrivals the base rate is measured over. */
const REVEAL_RATE_WINDOW_MS = 1500;
/** The shortest span two arrivals must cover before their rate can be trusted. */
const REVEAL_MIN_SPAN_MS = 100;
/** Frame length used to convert chars/ms into chars/frame (~60 fps). */
const REVEAL_FRAME_MS = 1000 / 60;

export type RevealField = 'content' | 'reasoning';

export interface RevealClock {
  now(): number;
  /** Queues a frame callback and returns its handle, or `undefined` when the
   *  environment cannot animate (no `requestAnimationFrame`). */
  requestFrame(callback: (now: number) => void): number | undefined;
  cancelFrame(handle: number): void;
}

const browserClock: RevealClock = {
  now: () => performance.now(),
  requestFrame: (callback) =>
    typeof requestAnimationFrame === 'function' ? requestAnimationFrame(callback) : undefined,
  cancelFrame: (handle) => {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle);
  },
};

interface RevealEntry {
  /** The revealed prefix of the message text. */
  shown: string;
  /** Arrived but not yet revealed. */
  queue: string;
  /** Recent arrivals for the base rate, oldest first. */
  arrivals: Array<{ at: number; chars: number }>;
}

/**
 * One queue per conversation and field. Entries survive a flush so tokens that
 * still land on the same bubble keep revealing; a replacement or a new bubble
 * drops them, and the next token seeds the reveal from the text already there.
 */
export class StreamRevealStore {
  private readonly conversations = new Map<string, Map<RevealField, RevealEntry>>();
  private readonly listeners = new Set<() => void>();
  private version = 0;
  private frameHandle: number | undefined;
  private reducedMotion = false;
  private documentHidden = false;

  constructor(private readonly clock: RevealClock = browserClock) {}

  /** Stable identities for `useSyncExternalStore`. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getVersion = (): number => this.version;

  /**
   * `seed` is the message text as it stands before this token: a bubble that
   * already has words keeps revealing from there instead of restarting empty.
   */
  enqueue(cid: string, field: RevealField, text: string, seed: string): void {
    if (text.length === 0) return;
    let fields = this.conversations.get(cid);
    if (!fields) {
      fields = new Map();
      this.conversations.set(cid, fields);
    }
    let entry = fields.get(field);
    if (!entry) {
      entry = { shown: seed, queue: '', arrivals: [] };
      fields.set(field, entry);
    }
    const now = this.clock.now();
    entry.arrivals.push({ at: now, chars: text.length });
    this.pruneArrivals(entry, now);
    if (this.reducedMotion || this.documentHidden) {
      // Nothing to animate - reduced motion wants no queue, and a hidden tab
      // throttles frames to ~1 Hz - so the text shows at once.
      entry.shown += text;
      this.notify();
      return;
    }
    entry.queue += text;
    // No notify here: the dispatch that carried this token re-renders anyway,
    // and the frame loop notifies when text actually appears.
    this.ensureLoop();
  }

  /** Show everything arrived so far; entries survive for tokens still to come. */
  flush(cid?: string): void {
    let changed = false;
    for (const [entryCid, fields] of this.conversations) {
      if (cid !== undefined && entryCid !== cid) continue;
      for (const entry of fields.values()) {
        if (entry.queue.length === 0) continue;
        entry.shown += entry.queue;
        entry.queue = '';
        changed = true;
      }
    }
    if (changed) {
      this.notify();
      this.stopLoopIfIdle();
    }
  }

  /** Forget a conversation's entries: its messages were replaced or finalized. */
  drop(cid: string): void {
    if (!this.conversations.delete(cid)) return;
    this.notify();
    this.stopLoopIfIdle();
  }

  dropField(cid: string, field: RevealField): void {
    const fields = this.conversations.get(cid);
    if (!fields?.delete(field)) return;
    if (fields.size === 0) this.conversations.delete(cid);
    this.notify();
    this.stopLoopIfIdle();
  }

  clear(): void {
    if (this.conversations.size === 0) return;
    this.conversations.clear();
    this.notify();
    this.stopLoopIfIdle();
  }

  /**
   * The prefix to render for `full`, or `full` itself when nothing is pending.
   * A diverged entry - a replaced message, a rolled-back turn - must never
   * truncate the stored text, so anything that is not a prefix shows in full.
   */
  revealedText(cid: string, field: RevealField, full: string): string {
    const entry = this.conversations.get(cid)?.get(field);
    if (!entry) return full;
    return full.startsWith(entry.shown) ? entry.shown : full;
  }

  setReducedMotion(reduce: boolean): void {
    if (this.reducedMotion === reduce) return;
    this.reducedMotion = reduce;
    if (reduce) this.flush();
  }

  /** rAF is throttled in a hidden tab: show what has arrived instead of
   *  dribbling it out on throttled frames. */
  setDocumentHidden(hidden: boolean): void {
    if (this.documentHidden === hidden) return;
    this.documentHidden = hidden;
    if (hidden) this.flush();
  }

  private pruneArrivals(entry: RevealEntry, now: number): void {
    const recent = entry.arrivals.filter((arrival) => now - arrival.at <= REVEAL_RATE_WINDOW_MS);
    entry.arrivals = recent.slice(-32);
  }

  /** The average arrival rate over the recent window, in characters per frame. */
  private baseCharsPerFrame(entry: RevealEntry): number {
    const recent = entry.arrivals;
    if (recent.length < 2) return REVEAL_FALLBACK_CHARS_PER_FRAME;
    const span = recent[recent.length - 1].at - recent[0].at;
    if (span < REVEAL_MIN_SPAN_MS) return REVEAL_FALLBACK_CHARS_PER_FRAME;
    const chars = recent.reduce((sum, arrival) => sum + arrival.chars, 0);
    return (chars / span) * REVEAL_FRAME_MS;
  }

  private ensureLoop(): void {
    if (this.frameHandle !== undefined || this.reducedMotion || this.documentHidden) return;
    const handle = this.clock.requestFrame(this.step);
    // No frames to animate with: show what has arrived at once.
    if (handle === undefined) this.flush();
    else this.frameHandle = handle;
  }

  private stopLoopIfIdle(): void {
    if (this.frameHandle === undefined) return;
    for (const fields of this.conversations.values()) {
      for (const entry of fields.values()) {
        if (entry.queue.length > 0) return;
      }
    }
    this.clock.cancelFrame(this.frameHandle);
    this.frameHandle = undefined;
  }

  private readonly step = (): void => {
    this.frameHandle = undefined;
    let revealedAny = false;
    let queuedAny = false;
    for (const fields of this.conversations.values()) {
      for (const entry of fields.values()) {
        if (entry.queue.length === 0) continue;
        const take = Math.max(
          1,
          Math.ceil(
            Math.max(this.baseCharsPerFrame(entry), entry.queue.length / REVEAL_BACKLOG_DIVISOR),
          ),
        );
        const slice = entry.queue.slice(0, take);
        entry.shown += slice;
        entry.queue = entry.queue.slice(slice.length);
        revealedAny = true;
        if (entry.queue.length > 0) queuedAny = true;
      }
    }
    if (revealedAny) this.notify();
    if (!queuedAny || this.reducedMotion || this.documentHidden) return;
    const handle = this.clock.requestFrame(this.step);
    // The environment stopped offering frames mid-stream: show the rest at once.
    if (handle === undefined) this.flush();
    else this.frameHandle = handle;
  };

  private notify(): void {
    this.version++;
    for (const listener of this.listeners) listener();
  }
}

/** The store the UI shares: one queue per conversation and field. */
export const streamReveal = new StreamRevealStore();

/**
 * The text each assistant bubble shows while its conversation streams: the
 * revealed prefixes of the last bubble's content and reasoning. Returns the
 * same array untouched when nothing is pending, so an idle transcript never
 * re-renders. Copy, search and export read the stored text, which this never
 * changes.
 */
export function applyStreamReveals(
  messages: AppMessage[],
  conversationId: string,
  store: StreamRevealStore = streamReveal,
): AppMessage[] {
  let target = -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role === 'assistant') {
      target = index;
      break;
    }
  }
  if (target < 0) return messages;
  const message = messages[target];
  const content = store.revealedText(conversationId, 'content', message.content);
  const reasoning = store.revealedText(conversationId, 'reasoning', message.reasoning ?? '');
  if (content === message.content && reasoning === (message.reasoning ?? '')) return messages;
  const clone: AppMessage = { ...message };
  if (content !== message.content) clone.revealedContent = content;
  if (reasoning !== (message.reasoning ?? '')) clone.revealedReasoning = reasoning;
  return [...messages.slice(0, target), clone, ...messages.slice(target + 1)];
}

/**
 * The messages the transcript renders: the last assistant bubble carries the
 * revealed prefixes of its text while its conversation streams. An idle
 * transcript gets the same array back, so nothing re-renders.
 */
export function useRevealedMessages(messages: AppMessage[], conversationId: string): AppMessage[] {
  const revealVersion = useSyncExternalStore(streamReveal.subscribe, streamReveal.getVersion);
  return useMemo(
    () => applyStreamReveals(messages, conversationId),
    [messages, conversationId, revealVersion],
  );
}

/**
 * The text a bubble holds before this token lands - what the reducer will
 * append to. Mirrors its targeting: tokens append to the last assistant
 * bubble, and a bubble that does not exist yet starts its reveal from nothing.
 */
function seedFor(state: State, cid: string, field: RevealField): string {
  const existing = state.messagesById[cid] ?? [];
  const last = existing[existing.length - 1];
  if (last?.role !== 'assistant') return '';
  return field === 'content' ? last.content : (last.reasoning ?? '');
}

/**
 * Dispatches one action through the reveal buffer and advances the running
 * state ref via the reducer so subsequent dispatches in the same tick see the
 * updated state rather than a stale pre-render snapshot.
 */
export function dispatchWithReveal(
  stateRef: { current: State },
  rawDispatch: (action: Action) => void,
  action: Action,
  store: StreamRevealStore = streamReveal,
): void {
  const prev = stateRef.current;
  applyStreamRevealForAction(action, prev, store);
  stateRef.current = reducer(prev, action);
  rawDispatch(action);
}

/**
 * The reveal effect of one dispatched action, applied before the reducer so a
 * batched render sees the full state and the moved queue together.
 */
export function applyStreamRevealForAction(
  action: Action,
  state: State,
  store: StreamRevealStore = streamReveal,
): void {
  switch (action.type) {
    case 'TOKEN': {
      const cid = resolveConvId(state, action.convId);
      // The answer phase ends the reasoning row it follows - sealReasoningSpan
      // does the same in the reducer - so its reveal must not lag behind.
      store.dropField(cid, 'reasoning');
      store.enqueue(cid, 'content', action.text, seedFor(state, cid, 'content'));
      return;
    }
    case 'REASONING_TOKEN': {
      const cid = resolveConvId(state, action.convId);
      store.enqueue(cid, 'reasoning', action.text, seedFor(state, cid, 'reasoning'));
      return;
    }
    case 'TOOL_CALL_PROGRESS':
      // Writing a call ends the prose for now, but tokens can still land on the
      // same bubble before the activity row does: flush, keep the entry.
      store.flush(resolveConvId(state, action.convId));
      return;
    case 'TOOL_ACTIVITY':
    case 'TOOL_RESULT':
    case 'FILE_DIFF':
    case 'NOTICE':
    case 'BACKEND_STARTING':
      // A non-text row lands after the bubble, so the next token opens a new
      // one: drop the entries - the old text shows in full, the new bubble
      // starts its reveal clean.
      store.drop(resolveConvId(state, action.convId));
      return;
    case 'GENERATION_STARTED':
    case 'USER_SEND':
    case 'MID_TURN_TELL':
      // A new prompt or turn finalizes whatever bubble was last.
      store.drop(resolveConvId(state, action.convId));
      return;
    case 'DONE':
    case 'ERROR':
    case 'BACKEND_DOWN':
      // The turn ended or stopped: whatever is still queued shows at once.
      store.flush(resolveConvId(state, action.convId));
      return;
    case 'SESSION_SYNC': {
      // Replaced messages never carry a reveal queue. A streaming chat the host
      // left out of this sync keeps its live rows and its queue.
      for (const synced of Object.keys(action.messagesById)) store.drop(synced);
      return;
    }
  }
}

/** A one-shot snapshot of the OS motion setting; the scroll glide reads it per arm. */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Keeps the store in step with the OS motion setting and the tab's visibility.
 * Mounted once by App; inert where matchMedia is absent.
 */
export function useStreamRevealEnvironment(): void {
  useEffect(() => {
    const media =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : undefined;
    const applyMotion = (): void => streamReveal.setReducedMotion(media?.matches ?? false);
    applyMotion();
    media?.addEventListener('change', applyMotion);
    const applyVisibility = (): void => streamReveal.setDocumentHidden(document.hidden);
    document.addEventListener('visibilitychange', applyVisibility);
    return () => {
      media?.removeEventListener('change', applyMotion);
      document.removeEventListener('visibilitychange', applyVisibility);
    };
  }, []);
}
