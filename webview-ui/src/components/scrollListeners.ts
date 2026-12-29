/**
 * The scroll event listeners and their handlers. Moved out of
 * `messageListScroll.ts` for the line limit; the main hook calls
 * `useScrollListeners` in the same position, so the scroll behavior is unchanged.
 */
import { useEffect } from 'react';
import { isScrollUpIntent, nextScrolledUp } from '../scrollFollow';

export interface ScrollListenersOptions {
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
}

export function useScrollListeners(options: ScrollListenersOptions): void {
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
  options: ScrollListenersOptions,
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

function createScrollEventHandlers(el: HTMLDivElement, options: ScrollListenersOptions) {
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
