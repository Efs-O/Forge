import { useCallback, useEffect, useRef } from 'react';
import type { AppMessage } from '../messageOps';
import { useTranscriptWindow } from '../useTranscriptWindow';
import { webviewDiagnostics } from '../WebviewDiagnostics';
import type { ActivityViewMode } from '../activityRows';
import { useFollowGlide } from './followGlide';
import type { OlderRemote } from '../transcriptTailMerge';
import { useScrollListeners } from './scrollListeners';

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
