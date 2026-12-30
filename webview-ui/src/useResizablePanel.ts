/**
 * The history panel's resizable size: the grip, the clamps, and the one message
 * the size travels out on.
 *
 * Three sources, in this order: what the person in this window just did (a
 * drag, a grip key press, a reset), then what the host stored for every window,
 * then the default — today's width with a height that fits this viewport. The
 * stored value is applied until this window's owner moves the grip, so a sync
 * arriving mid-drag cannot snap the panel back, and so a reload or a second
 * window still opens the panel the way it was last sized.
 *
 * The clamps never rewrite the stored value: `clampPanelSize` runs when the size
 * is *applied*, so a window with a narrow sidebar does not cost the owner the
 * width they chose in a wide one.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  Dispatch,
  KeyboardEvent as ReactKeyboardEvent,
  MutableRefObject,
  PointerEvent as ReactPointerEvent,
  RefObject,
  SetStateAction,
} from 'react';
import {
  DEFAULT_PANEL_WIDTH,
  PANEL_MIN_HEIGHT,
  VIEWPORT_HEIGHT_FRACTION,
  clampPanelSize,
  type HistoryPanelSize,
} from '../../src/sidebar/historyPanelSize';
import { vscode } from './vscode';

/** The grip's keyboard step: 10 px, or 40 px with Shift. */
const KEY_STEP_PX = 10;
const SHIFT_KEY_STEP_PX = 40;
/** Room left at the bottom so a panel that fills the viewport does not cover the composer's last pixel row. */
const VIEWPORT_EDGE_GAP_PX = 8;
/**
 * The inset each side of `#history-panel`, in `styles/sessions-panel.css`
 * (`left: 6px; right: 6px; max-width: calc(100% - 12px)`). Keep the two in step:
 * the room is measured from the block, so the panel's drawn width is this less.
 */
export const HISTORY_PANEL_SIDE_INSET_PX = 6;

const sameSize = (a: HistoryPanelSize | undefined, b: HistoryPanelSize | undefined): boolean =>
  a?.width === b?.width && a?.height === b?.height;

function measureViewport(): { width: number; height: number } {
  const root = document.documentElement;
  return {
    // `clientWidth` excludes a classic scrollbar; `innerWidth` does not, and the
    // webview can have one while the sidebar is being resized under it.
    width: root.clientWidth || window.innerWidth,
    height: root.clientHeight || window.innerHeight,
  };
}

/** What the panel needs: its applied size, and the props that make a grip. */
export interface ResizablePanel {
  /** The size to apply, or `undefined` while the panel is collapsed. */
  size: HistoryPanelSize | undefined;
  gripProps: {
    className: string;
    role: 'separator';
    'aria-label': string;
    'aria-valuetext': string;
    tabIndex: number;
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
    onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
    onDoubleClick: () => void;
  };
}

type PanelRoom = { width: number; height: number };
type PanelDragStart = { x: number; y: number; width: number; height: number };

function postPanelSize(size: HistoryPanelSize | null): void {
  vscode.postMessage({ type: 'historyPanelSize', size });
}

function readSessionSyncPanelSize(data: unknown): HistoryPanelSize | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  if (!('type' in data) || data.type !== 'sessionSync') return undefined;
  if (!('historyPanelSize' in data)) return undefined;
  const size = data.historyPanelSize;
  if (typeof size !== 'object' || size === null) return undefined;
  if (!('width' in size) || !('height' in size)) return undefined;
  if (typeof size.width !== 'number' || typeof size.height !== 'number') return undefined;
  return { width: size.width, height: size.height };
}

function usePanelSizeSignals(
  setSavedByHost: Dispatch<SetStateAction<HistoryPanelSize | undefined>>,
  setViewport: Dispatch<SetStateAction<PanelRoom>>,
  chosenRef: MutableRefObject<HistoryPanelSize | null | undefined>,
  draggingRef: MutableRefObject<boolean>,
): void {
  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>): void => {
      const panelSize = readSessionSyncPanelSize(event.data);
      if (!panelSize) return;
      // Do not let an older sync move the panel during a drag or after local ownership.
      if (draggingRef.current || chosenRef.current !== undefined) return;
      setSavedByHost((current) => (sameSize(current, panelSize) ? current : panelSize));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  useEffect(() => {
    const onResize = (): void => setViewport(measureViewport());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
}

/** Where the panel starts, and the width of the box it floats in. */
interface PanelBox {
  top: number;
  width: number;
}

/**
 * The panel's own room: its top, and the width of its containing block
 * (`#chats-panel`, which the chat card insets from the viewport). Measured
 * before paint, and again whenever that block changes size.
 */
function useMeasuredPanelBox(
  panelRef: RefObject<HTMLElement | null>,
  expanded: boolean,
  viewport: PanelRoom,
  setPanelBox: Dispatch<SetStateAction<PanelBox>>,
): void {
  useLayoutEffect(() => {
    if (!expanded) return;
    const panel = panelRef.current;
    // Absolutely positioned, so offsetParent is the containing block. No parent
    // (the panel is hidden) means nothing to measure: keep the last value.
    const container = panel?.offsetParent;
    if (!panel || !(container instanceof HTMLElement)) return;
    const measure = (): void => {
      const next = { top: panel.offsetTop, width: container.clientWidth };
      setPanelBox((current) =>
        current.top === next.top && current.width === next.width ? current : next,
      );
    };
    measure();
    // The block can change width without a window resize (the card's inset
    // moves at the narrow breakpoint), so watch the block itself too.
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [expanded, panelRef, viewport]);
}

function finishPanelDrag(
  event: ReactPointerEvent<HTMLElement>,
  draggingRef: MutableRefObject<boolean>,
  dragStartRef: MutableRefObject<PanelDragStart | null>,
  liveSizeRef: MutableRefObject<HistoryPanelSize | null>,
): void {
  if (!draggingRef.current) return;
  draggingRef.current = false;
  dragStartRef.current = null;
  try {
    event.currentTarget.releasePointerCapture(event.pointerId);
  } catch {
    // Capture is already gone when the pointer left the window mid-drag.
  }
  const moved = liveSizeRef.current;
  liveSizeRef.current = null;
  // Persist once per drag, not once per pointer move.
  if (moved) postPanelSize(moved);
}

function startPanelDrag(
  event: ReactPointerEvent<HTMLElement>,
  size: HistoryPanelSize | undefined,
  draggingRef: MutableRefObject<boolean>,
  dragStartRef: MutableRefObject<PanelDragStart | null>,
  liveSizeRef: MutableRefObject<HistoryPanelSize | null>,
): void {
  if (!size) return;
  event.preventDefault();
  event.currentTarget.setPointerCapture(event.pointerId);
  draggingRef.current = true;
  dragStartRef.current = {
    x: event.clientX,
    y: event.clientY,
    width: size.width,
    height: size.height,
  };
  liveSizeRef.current = size;
}

function movePanelDrag(
  event: ReactPointerEvent<HTMLElement>,
  dragStartRef: MutableRefObject<PanelDragStart | null>,
  liveSizeRef: MutableRefObject<HistoryPanelSize | null>,
  setChosen: Dispatch<SetStateAction<HistoryPanelSize | null | undefined>>,
  room: PanelRoom,
): void {
  const start = dragStartRef.current;
  if (!start) return;
  const next = clampPanelSize(
    {
      // Whole pixels are required by the host's integer size schema.
      width: Math.round(start.width + (event.clientX - start.x)),
      height: Math.round(start.height + (event.clientY - start.y)),
    },
    room.width,
    room.height,
  );
  liveSizeRef.current = next;
  setChosen(next);
}

function resizePanelByKey(
  event: ReactKeyboardEvent<HTMLElement>,
  size: HistoryPanelSize | undefined,
  room: PanelRoom,
  setChosen: Dispatch<SetStateAction<HistoryPanelSize | null | undefined>>,
): void {
  const step = event.shiftKey ? SHIFT_KEY_STEP_PX : KEY_STEP_PX;
  const delta =
    event.key === 'ArrowRight'
      ? { width: step, height: 0 }
      : event.key === 'ArrowLeft'
        ? { width: -step, height: 0 }
        : event.key === 'ArrowDown'
          ? { width: 0, height: step }
          : event.key === 'ArrowUp'
            ? { width: 0, height: -step }
            : undefined;
  if (!delta || !size) return;
  event.preventDefault();
  const next = clampPanelSize(
    { width: size.width + delta.width, height: size.height + delta.height },
    room.width,
    room.height,
  );
  if (sameSize(next, size)) return;
  setChosen(next);
  // A key press is one action, so persist it immediately.
  postPanelSize(next);
}

/**
 * @param panelRef the panel element, so the grip can measure where the panel
 * actually starts (`top: 100%` of the chat header) instead of guessing at the
 * header's height.
 * @param expanded whether the panel is open — a closed panel has no size to
 * apply, and its `offsetTop` is not measurable while `hidden`.
 */
export function useResizablePanel(
  panelRef: RefObject<HTMLElement | null>,
  expanded: boolean,
): ResizablePanel {
  // `undefined`: nothing chosen in this window yet, so the host's stored value
  // (or the default) still rules. `null`: the owner reset, so the default wins
  // even if a stored value exists for another window.
  const [chosen, setChosen] = useState<HistoryPanelSize | null | undefined>(undefined);
  const [savedByHost, setSavedByHost] = useState<HistoryPanelSize | undefined>(undefined);
  const [viewport, setViewport] = useState(measureViewport);
  const [panelBox, setPanelBox] = useState<PanelBox>({ top: 0, width: 0 });
  const chosenRef = useRef<HistoryPanelSize | null | undefined>(undefined);
  const draggingRef = useRef(false);
  const dragStartRef = useRef<{ x: number; y: number; width: number; height: number } | null>(null);
  const liveSizeRef = useRef<HistoryPanelSize | null>(null);
  chosenRef.current = chosen;

  // The saved size arrives through sessionSync, while a viewport change re-clamps it.
  usePanelSizeSignals(setSavedByHost, setViewport, chosenRef, draggingRef);
  // Measured before paint, so the panel never shows one frame at the wrong size.
  useMeasuredPanelBox(panelRef, expanded, viewport, setPanelBox);

  const room = useMemo(
    () => ({
      // The width the panel has: its containing block, not the viewport. The
      // chat card insets the header, so a viewport-wide panel overflows it.
      width: panelBox.width
        ? Math.max(0, panelBox.width - HISTORY_PANEL_SIDE_INSET_PX * 2)
        : viewport.width,
      // 90% of the viewport, and never past the space between where the panel
      // actually starts and the bottom of the window.
      height: Math.max(
        PANEL_MIN_HEIGHT,
        Math.min(
          Math.floor(viewport.height * VIEWPORT_HEIGHT_FRACTION),
          viewport.height - panelBox.top - VIEWPORT_EDGE_GAP_PX,
        ),
      ),
    }),
    [viewport, panelBox],
  );

  const size = expanded
    ? clampPanelSize(
        chosen ??
          savedByHost ?? {
            // The default: today's width, and as tall as this viewport allows.
            width: Math.min(DEFAULT_PANEL_WIDTH, room.width),
            height: room.height,
          },
        room.width,
        room.height,
      )
    : undefined;

  return {
    size,
    gripProps: {
      className: 'history-resize-grip',
      role: 'separator',
      'aria-label': 'Resize the history panel',
      'aria-valuetext': size ? `${size.width} by ${size.height} pixels` : 'default size',
      tabIndex: 0,
      onPointerDown: (event) => startPanelDrag(event, size, draggingRef, dragStartRef, liveSizeRef),
      onPointerMove: (event) => movePanelDrag(event, dragStartRef, liveSizeRef, setChosen, room),
      onPointerUp: (event) => finishPanelDrag(event, draggingRef, dragStartRef, liveSizeRef),
      onPointerCancel: (event) => finishPanelDrag(event, draggingRef, dragStartRef, liveSizeRef),
      onKeyDown: (event) => resizePanelByKey(event, size, room, setChosen),
      onDoubleClick: () => {
        // Reset forgets the key entirely, so the default returns for every
        // window rather than for this one only.
        setChosen(null);
        postPanelSize(null);
      },
    },
  };
}
