import React, { useRef } from 'react';

/** The thread list's width in px, and the range the divider clamps it to. */
const LEFT_MIN = 200;
const LEFT_MAX = 520;
export const LEFT_DEFAULT = 300;

export function clampLeft(value: number): number {
  return Math.min(LEFT_MAX, Math.max(LEFT_MIN, Math.round(value)));
}

export interface AgentBoardDivider {
  start: (event: React.PointerEvent<HTMLDivElement>) => void;
  move: (event: React.PointerEvent<HTMLDivElement>) => void;
  finish: (event: React.PointerEvent<HTMLDivElement>) => void;
}

/**
 * Drag the thread list's divider, held by pointer capture.
 *
 * The first version listened on `window` for `mousemove` and `mouseup`, and
 * removed both — and the `ab-dragging` body class that pins `cursor:
 * col-resize` over the panel — only inside `mouseup`. It had no cancel, blur or
 * unmount path, and it saved the width only there, so a drag that ended without
 * a `mouseup` reaching this webview left the classes on and the width unsaved.
 * `setPointerCapture` routes every later pointer event of this id to the
 * divider — up, cancel, or whatever else ends it — so while the divider is
 * mounted the drag always ends, always clears its classes, and always saves the
 * width it reached (BL-061). Unmounting mid-drag runs no handler here, so
 * `ab-dragging` would stay on the body until the panel reloads.
 *
 * @param leftWidth the width as this render sees it, so a width the host changed
 * between renders is the one a drag starts from.
 * @param setLeftWidth live width for the drag, so the panel follows the pointer.
 * @param saveWidth persists the width once per drag, not once per move.
 */
export function useAgentBoardDivider(
  leftWidth: number,
  setLeftWidth: (width: number) => void,
  saveWidth: (width: number) => void,
): AgentBoardDivider {
  const draggedWidth = useRef(leftWidth);
  const activePointerId = useRef<number | undefined>(undefined);
  return {
    start: (event): void => {
      event.preventDefault();
      const handle = event.currentTarget;
      handle.setPointerCapture(event.pointerId);
      activePointerId.current = event.pointerId;
      draggedWidth.current = leftWidth;
      handle.classList.add('ab-drag');
      document.body.classList.add('ab-dragging');
    },
    move: (event): void => {
      if (activePointerId.current !== event.pointerId) return;
      draggedWidth.current = clampLeft(event.clientX);
      setLeftWidth(draggedWidth.current);
    },
    finish: (event): void => {
      if (activePointerId.current !== event.pointerId) return;
      activePointerId.current = undefined;
      const handle = event.currentTarget;
      handle.classList.remove('ab-drag');
      document.body.classList.remove('ab-dragging');
      try {
        handle.releasePointerCapture(event.pointerId);
      } catch {
        // `finish` also runs from `lostpointercapture`, where the capture is
        // already gone, and releasing an id that is no longer active throws.
      }
      saveWidth(draggedWidth.current);
    },
  };
}
