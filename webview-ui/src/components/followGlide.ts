import { useCallback, useRef } from 'react';
import { prefersReducedMotion } from '../streamReveal';

// Follow glide: while following during streaming, the view travels to the new
// bottom instead of snapping one line per frame. Tau is the one named constant
// (about 120 ms to arrive); there is no config knob. Reference maths:
// .forge/tmp/stream-smoothness-mockup.html frame().
const FOLLOW_GLIDE_TAU_MS = 40;
const GLIDE_SNAP_PX = 0.5;
const GLIDE_USER_SCROLL_PX = 2;
const GLIDE_MAX_FRAME_MS = 64;
const GLIDE_FIRST_FRAME_MS = 1000 / 60;

/**
 * The streaming follow: per frame `pos += (target - pos) * (1 - exp(-dt/tau))`
 * toward the bottom, with a half-pixel snap on arrival. It stops when the
 * reader scrolls up (the intent listeners latch it), when the view moves by
 * more than the write tolerance mid-glide (a drag or flick the intent
 * classifiers did not see), when the turn ends, or on arrival - and the next
 * growth re-arms it. Reduced motion, and a browser without frames, fall back
 * to the instant settle.
 */
export function useFollowGlide(options: {
  containerRef: React.RefObject<HTMLDivElement | null>;
  activeRef: React.MutableRefObject<boolean>;
  userScrolledUp: React.MutableRefObject<boolean>;
  cancelSettling: React.MutableRefObject<(() => void) | undefined>;
  streamingRef: React.MutableRefObject<boolean>;
  settleToBottom: () => void;
}): () => void {
  const { containerRef, activeRef, userScrolledUp, cancelSettling, streamingRef, settleToBottom } =
    options;
  const gliding = useRef(false);
  const glideToBottom = useCallback(() => {
    const el = containerRef.current;
    if (!el || !activeRef.current || userScrolledUp.current) return;
    // Settling and gliding share the cancel slot, and the reader's own scroll
    // handlers cancel whichever is running. A running glide is never cancelled
    // from here: it re-reads the target each frame, and cancelling plus
    // re-arming on every streamed mutation resets the write tolerance and the
    // frame clock - while mutations land every frame (a thinking block
    // streaming under an expanded view) the loop never completes a step and
    // the view stops following the bottom.
    if (gliding.current) return;
    cancelSettling.current?.();
    if (prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
      settleToBottom();
      return;
    }
    gliding.current = true;
    let cancelled = false;
    let raf = 0;
    let lastWritten: number | undefined;
    let lastFrameAt: number | undefined;
    const stop = () => {
      cancelled = true;
      gliding.current = false;
      if (raf) cancelAnimationFrame(raf);
      if (cancelSettling.current === stop) cancelSettling.current = undefined;
    };
    const step = (now: number) => {
      if (cancelled) return;
      const dt =
        lastFrameAt === undefined
          ? GLIDE_FIRST_FRAME_MS
          : Math.min(GLIDE_MAX_FRAME_MS, Math.max(0, now - lastFrameAt));
      lastFrameAt = now;
      if (!activeRef.current || userScrolledUp.current || !streamingRef.current) {
        stop();
        return;
      }
      if (
        lastWritten !== undefined &&
        Math.abs(el.scrollTop - lastWritten) > GLIDE_USER_SCROLL_PX
      ) {
        // The reader moved the view mid-glide: stop here and let them keep it.
        stop();
        return;
      }
      const target = el.scrollHeight - el.clientHeight;
      const pos = lastWritten ?? el.scrollTop;
      const next = pos + (target - pos) * (1 - Math.exp(-dt / FOLLOW_GLIDE_TAU_MS));
      if (Math.abs(target - next) < GLIDE_SNAP_PX) {
        el.scrollTop = target;
        stop();
        return;
      }
      lastWritten = next;
      el.scrollTop = next;
      raf = requestAnimationFrame(step);
    };
    cancelSettling.current = stop;
    raf = requestAnimationFrame(step);
  }, [activeRef, cancelSettling, containerRef, streamingRef, userScrolledUp, settleToBottom]);
  return glideToBottom;
}
