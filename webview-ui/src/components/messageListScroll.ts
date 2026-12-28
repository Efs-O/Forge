import { useCallback, useEffect, useRef } from 'react';
import { isScrollUpIntent, nextScrolledUp } from '../scrollFollow';
import type { AppMessage } from '../messageOps';
import { useTranscriptWindow } from '../useTranscriptWindow';
import { webviewDiagnostics } from '../WebviewDiagnostics';
import type { ActivityViewMode } from '../activityRows';
import { useFollowGlide } from './followGlide';
import type { OlderRemote } from '../transcriptTailMerge';

const WARM_ROW_THRESHOLD = 10;

export function useMessageListScrollState(options: {
  messages: AppMessage[];
  conversationId: string;
  activityView: ActivityViewMode;
  active: boolean;
  streaming: boolean;
  olderRemote?: OlderRemote | undefined;
}) {
  const { messages, conversationId, activityView, active, streaming, olderRemote } = options;
  const containerRef = useRef<HTMLDivElement>(null);
  const userScrolledUp = useRef(false);
  const savedScrollTop = useRef(0);
  const cancelSettling = useRef<(() => void) | undefined>(undefined);
  const {
    rows,
    visibleMessageCount,
    newerCount,
    hiddenCount,
    loadEarlier,
    holdWindow,
    followTail,
  } = useTranscriptWindow(
    messages,
    conversationId,
    activityView,
    containerRef,
    userScrolledUp,
    cancelSettling,
    olderRemote,
  );
  const newerCountRef = useRef(newerCount);
  newerCountRef.current = newerCount;
  if (active) webviewDiagnostics.recordRendered(visibleMessageCount - newerCount);

  const activeRef = useRef(active);
  activeRef.current = active;
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  const { scrollToBottom, settleToBottom } = useScrollPositioning({
    containerRef,
    userScrolledUp,
    activeRef,
    cancelSettling,
  });
  const glideToBottom = useFollowGlide({
    containerRef,
    activeRef,
    userScrolledUp,
    cancelSettling,
    streamingRef,
    settleToBottom,
  });
  useScrollListeners({
    containerRef,
    activeRef,
    userScrolledUp,
    newerCountRef,
    savedScrollTop,
    cancelSettling,
    streamingRef,
    settleToBottom,
    glideToBottom,
    holdWindow,
    followTail,
  });
  useMutationScrollObserver({
    containerRef,
    activeRef,
    userScrolledUp,
    streamingRef,
    settleToBottom,
    glideToBottom,
  });
  useTranscriptFollowing({
    active,
    conversationId,
    messages,
    rows,
    streaming,
    containerRef,
    userScrolledUp,
    savedScrollTop,
    cancelSettling,
    scrollToBottom,
    settleToBottom,
  });

  return {
    containerRef,
    userScrolledUp,
    rows,
    visibleMessageCount,
    newerCount,
    hiddenCount,
    loadEarlier,
    followTail,
    settleToBottom,
  };
}

function useScrollPositioning(options: {
  containerRef: React.RefObject<HTMLDivElement | null>;
  userScrolledUp: React.MutableRefObject<boolean>;
  activeRef: React.MutableRefObject<boolean>;
  cancelSettling: React.MutableRefObject<(() => void) | undefined>;
}) {
  const { containerRef, userScrolledUp, activeRef, cancelSettling } = options;
  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = containerRef.current;
    if (!el) return;
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  const settleToBottom = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    cancelSettling.current?.();
    scrollToBottom('auto');
    if (typeof requestAnimationFrame !== 'function') return;
    let raf = 0;
    let cancelled = false;
    let frame = 0;
    let stableFrames = 0;
    let previousHeight = -1;
    const step = () => {
      if (cancelled || userScrolledUp.current || !activeRef.current) return;
      scrollToBottom('auto');
      frame++;
      const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (distFromBottom <= 1 && el.scrollHeight === previousHeight) stableFrames++;
      else stableFrames = 0;
      previousHeight = el.scrollHeight;
      if (stableFrames < 4 && frame < 120) {
        raf = requestAnimationFrame(step);
      } else {
        cancelSettling.current = undefined;
      }
    };
    raf = requestAnimationFrame(step);
    const cancel = () => {
      cancelled = true;
      if (raf) cancelAnimationFrame(raf);
      if (cancelSettling.current === cancel) cancelSettling.current = undefined;
    };
    cancelSettling.current = cancel;
    return () => {
      cancel();
      if (cancelSettling.current === cancel) cancelSettling.current = undefined;
    };
  }, [activeRef, cancelSettling, scrollToBottom, userScrolledUp]);

  return { scrollToBottom, settleToBottom };
}

function useScrollListeners(options: {
  containerRef: React.RefObject<HTMLDivElement | null>;
  activeRef: React.MutableRefObject<boolean>;
  userScrolledUp: React.MutableRefObject<boolean>;
  newerCountRef: React.MutableRefObject<number>;
  savedScrollTop: React.MutableRefObject<number>;
  cancelSettling: React.MutableRefObject<(() => void) | undefined>;
  streamingRef: React.MutableRefObject<boolean>;
  settleToBottom: () => void;
  glideToBottom: () => void;
  holdWindow: () => void;
  followTail: () => void;
}): void {
  const {
    containerRef,
    activeRef,
    userScrolledUp,
    newerCountRef,
    savedScrollTop,
    cancelSettling,
    streamingRef,
    settleToBottom,
    glideToBottom,
    holdWindow,
    followTail,
  } = options;
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const resize =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(() => {
            if (activeRef.current && !userScrolledUp.current) {
              settleToBottom();
            }
          });
    resize?.observe(el);
    const disposeEvents = attachScrollEventListeners(el, options);
    return () => {
      disposeEvents();
      resize?.disconnect();
    };
  }, [
    activeRef,
    cancelSettling,
    containerRef,
    followTail,
    glideToBottom,
    holdWindow,
    newerCountRef,
    savedScrollTop,
    settleToBottom,
    streamingRef,
    userScrolledUp,
  ]);
}

function attachScrollEventListeners(
  element: HTMLDivElement,
  options: Parameters<typeof useScrollListeners>[0],
): () => void {
  const handlers = createScrollEventHandlers(element, options);
  element.addEventListener('scroll', handlers.onScroll, { passive: true });
  element.addEventListener('wheel', handlers.onWheel, { passive: true });
  element.addEventListener('keydown', handlers.onKeyDown);
  element.addEventListener('touchstart', handlers.onTouchStart, { passive: true });
  element.addEventListener('touchmove', handlers.onTouchMove, { passive: true });
  element.addEventListener('pointerdown', handlers.onPointerDown, { passive: true });
  window.addEventListener('pointerup', handlers.onPointerUp, { passive: true });
  element.addEventListener('load', handlers.onLoad, true);
  return () => {
    element.removeEventListener('scroll', handlers.onScroll);
    element.removeEventListener('wheel', handlers.onWheel);
    element.removeEventListener('keydown', handlers.onKeyDown);
    element.removeEventListener('touchstart', handlers.onTouchStart);
    element.removeEventListener('touchmove', handlers.onTouchMove);
    element.removeEventListener('pointerdown', handlers.onPointerDown);
    window.removeEventListener('pointerup', handlers.onPointerUp);
    element.removeEventListener('load', handlers.onLoad, true);
  };
}

function createScrollEventHandlers(
  el: HTMLDivElement,
  options: Parameters<typeof useScrollListeners>[0],
) {
  const state: {
    lastScrollTop: number;
    touchY: number | undefined;
    scrollbarPointer: boolean;
  } = { lastScrollTop: el.scrollTop, touchY: undefined, scrollbarPointer: false };
  const onScroll = () => {
    if (!options.activeRef.current) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    options.userScrolledUp.current =
      options.newerCountRef.current > 0 && distFromBottom <= 1
        ? true
        : nextScrolledUp(options.userScrolledUp.current, { distFromBottom });
    if (
      state.scrollbarPointer &&
      isScrollUpIntent({ kind: 'scrollbar', delta: el.scrollTop - state.lastScrollTop }) &&
      distFromBottom > 1
    ) {
      options.userScrolledUp.current = true;
      options.cancelSettling.current?.();
    }
    state.lastScrollTop = el.scrollTop;
    options.savedScrollTop.current = el.scrollTop;
    if (options.userScrolledUp.current) options.holdWindow();
    else if (distFromBottom <= 1 && options.newerCountRef.current === 0) options.followTail();
  };
  const onLoad = () => {
    if (!options.activeRef.current || options.userScrolledUp.current) return;
    if (options.streamingRef.current) options.glideToBottom();
    else options.settleToBottom();
  };
  const onWheel = (event: WheelEvent) => {
    if (
      isScrollUpIntent({ kind: 'wheel', delta: event.deltaY }) &&
      el.scrollHeight > el.clientHeight
    ) {
      options.userScrolledUp.current = true;
      options.cancelSettling.current?.();
      options.holdWindow();
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (isScrollUpIntent({ kind: 'keyboard', key: event.key, shiftKey: event.shiftKey })) {
      options.userScrolledUp.current = true;
      options.cancelSettling.current?.();
      options.holdWindow();
    }
  };
  const onTouchStart = (event: TouchEvent) => {
    state.touchY = event.touches[0]?.clientY;
  };
  const onTouchMove = (event: TouchEvent) => {
    const nextY = event.touches[0]?.clientY;
    if (state.touchY !== undefined && nextY !== undefined && state.touchY < nextY) {
      if (isScrollUpIntent({ kind: 'touch', delta: state.touchY - nextY })) {
        options.userScrolledUp.current = true;
        options.cancelSettling.current?.();
        options.holdWindow();
      }
    }
    state.touchY = nextY;
  };
  const onPointerDown = (event: PointerEvent) => {
    const rect = el.getBoundingClientRect();
    const scrollbarWidth = el.offsetWidth - el.clientWidth;
    state.scrollbarPointer = scrollbarWidth > 0 && event.clientX >= rect.right - scrollbarWidth;
  };
  const onPointerUp = () => {
    state.scrollbarPointer = false;
  };
  return {
    onScroll,
    onLoad,
    onWheel,
    onKeyDown,
    onTouchStart,
    onTouchMove,
    onPointerDown,
    onPointerUp,
  };
}

function useMutationScrollObserver(options: {
  containerRef: React.RefObject<HTMLDivElement | null>;
  activeRef: React.MutableRefObject<boolean>;
  userScrolledUp: React.MutableRefObject<boolean>;
  streamingRef: React.MutableRefObject<boolean>;
  settleToBottom: () => void;
  glideToBottom: () => void;
}): void {
  const { containerRef, activeRef, userScrolledUp, streamingRef, settleToBottom, glideToBottom } =
    options;
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof MutationObserver === 'undefined') return;
    // Following during streaming glides to the new bottom - an instant jump
    // here snaps the view one line per token. Every other follow (a settled
    // transcript, a resize of one) stays instant.
    const followBottom = () => {
      if (streamingRef.current) glideToBottom();
      else settleToBottom();
    };
    const resizeRows =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(() => {
            if (activeRef.current && !userScrolledUp.current) followBottom();
          });
    const observedRows = new Set<Element>();
    const syncRows = () => {
      const tail = new Set<Element>();
      let row = el.lastElementChild;
      for (let count = 0; row && count < 8; count++) {
        tail.add(row);
        row = row.previousElementSibling;
      }
      for (const row of observedRows) {
        if (!tail.has(row)) {
          resizeRows?.unobserve(row);
          observedRows.delete(row);
        }
      }
      for (const row of tail) {
        if (!observedRows.has(row)) {
          resizeRows?.observe(row);
          observedRows.add(row);
        }
      }
    };
    const observer = new MutationObserver(() => {
      syncRows();
      if (!activeRef.current) return;
      if (!userScrolledUp.current) followBottom();
    });
    syncRows();
    observer.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      resizeRows?.disconnect();
    };
  }, [activeRef, containerRef, settleToBottom, userScrolledUp, streamingRef, glideToBottom]);
}

function useTranscriptFollowing(options: {
  active: boolean;
  conversationId: string;
  messages: AppMessage[];
  rows: ReturnType<typeof useTranscriptWindow>['rows'];
  streaming: boolean;
  containerRef: React.RefObject<HTMLDivElement | null>;
  userScrolledUp: React.MutableRefObject<boolean>;
  savedScrollTop: React.MutableRefObject<number>;
  cancelSettling: React.MutableRefObject<(() => void) | undefined>;
  scrollToBottom: (behavior?: ScrollBehavior) => void;
  settleToBottom: () => void;
}): void {
  const {
    active,
    conversationId,
    messages,
    rows,
    streaming,
    containerRef,
    userScrolledUp,
    savedScrollTop,
    cancelSettling,
    scrollToBottom,
    settleToBottom,
  } = options;
  const shownConversation = useRef<string | undefined>(undefined);
  const warmedRowCount = useRef(0);
  const warmRowSizes = useCallback((el: HTMLDivElement) => {
    if (typeof requestAnimationFrame !== 'function') return;
    el.classList.add('cv-warm');
    let raf = requestAnimationFrame(() => {
      raf = requestAnimationFrame(() => el.classList.remove('cv-warm'));
    });
    return () => {
      cancelAnimationFrame(raf);
      el.classList.remove('cv-warm');
    };
  }, []);

  useEffect(() => {
    if (!active) cancelSettling.current?.();
  }, [active, cancelSettling]);

  useEffect(() => () => cancelSettling.current?.(), [cancelSettling]);

  useEffect(() => {
    if (shownConversation.current !== conversationId) {
      shownConversation.current = conversationId;
      userScrolledUp.current = false;
      return settleToBottom();
    }
    if (!active) return undefined;
    if (userScrolledUp.current) return undefined;
    // While streaming, the mutation observer glides to the new bottom; a jump
    // here would snap on every token, and a CSS 'smooth' would restart on each.
    if (!streaming) scrollToBottom('smooth');
    return undefined;
  }, [
    active,
    conversationId,
    messages,
    rows,
    scrollToBottom,
    settleToBottom,
    streaming,
    userScrolledUp,
  ]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !active) return;
    const grown = rows.length - warmedRowCount.current;
    warmedRowCount.current = rows.length;
    if (grown <= WARM_ROW_THRESHOLD) return;
    return warmRowSizes(el);
  }, [active, containerRef, rows.length, warmRowSizes]);

  useEffect(() => {
    if (!active) return;
    if (userScrolledUp.current) {
      const el = containerRef.current;
      if (el) el.scrollTop = savedScrollTop.current;
      return;
    }
    return settleToBottom();
  }, [active, containerRef, savedScrollTop, settleToBottom, userScrolledUp]);
}
