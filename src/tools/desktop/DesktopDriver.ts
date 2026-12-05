/** Contract for desktop capture and input: coordinates are physical pixels; every input rechecks the approved foreground HWND and bounds; UAC, taskbar, editor forks, and system chords remain guarded. Held inputs are released on completion, abort, timeout, or driver death. */

import type { CoordSpace } from './coordinateTransform';

interface DesktopRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopPoint {
  x: number;
  y: number;
}

/** A top-level window, in physical pixels. */
export interface DesktopWindow {
  /** The HWND (as a string — HWNDs are pointer-sized and exceed safe int). */
  id: string;
  title: string;
  rect: DesktopRect;
}

type DesktopCaptureTarget = { kind: 'window'; title: string } | { kind: 'monitor'; index: number };

/** True only on Windows: the desktop driver is PowerShell over Win32, so every desktop tool hides itself on any other platform. */
export const isWindowsDesktop = (): boolean => process.platform === 'win32';

/** Requires a finite non-negative integer monitor ordinal; the driver separately refuses indices beyond the available display count. */
export function assertMonitorIndex(index: unknown): number {
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) {
    throw new Error(
      `desktop_capture: monitor must be a whole number 0 or greater (got ${
        typeof index === 'number' ? String(index) : `${typeof index}`
      }); monitor 0 is the primary display, 1 the next, and so on`,
    );
  }
  return index;
}

/** System chords (`win+*`, `alt+f4`, `ctrl+alt+*`) always require explicit approval; after approval, the target-window gate still applies. */
export function isSystemChord(keys: readonly string[]): boolean {
  const set = new Set(keys.map((k) => k.toLowerCase()));
  if (set.has('win')) return true;
  if (set.has('alt') && set.has('f4')) return true;
  if (set.has('ctrl') && set.has('alt')) return true;
  return false;
}

/** Capture frame bound to its dimensions, origin, and approved target; the union requires window or monitor metadata for the matching capture type. */
interface DesktopCaptureBase {
  captureId: string;
  /** PNG bytes (the tool wraps these into a MultimodalToolResult). */
  png: Buffer;
  /** The returned image's width (after any downscale) — what the model is told about. */
  width: number;
  /** The returned image's height. */
  height: number;
  /** Reported for information only — not a term in the transform (B6). */
  dpiScale: number;
  /** Physical-pixel origin of the captured region (e.g. the window's top-left). */
  origin: DesktopPoint;
  /**
   * The PHYSICAL size of the region actually captured, before any downscale.
   * Distinct from `width`/`height` (the returned image): comparing an image
   * size to a physical rect is the mistake report §3.7 walked into.
   */
  captureWidth: number;
  captureHeight: number;
}

/** A window capture: binds the approved control target (B2). */
interface DesktopWindowCapture extends DesktopCaptureBase {
  kind: 'window';
  approvedHwnd: string;
  approvedPid: number;
  /** The captured window's title. */
  title: string;
}

/** A monitor capture: read-only, and truthful about which display it took. */
export interface DesktopMonitorCapture extends DesktopCaptureBase {
  kind: 'monitor';
  /** The display actually captured — must equal the index that was requested. */
  monitorIndex: number;
  /** How many displays exist, so the caller can see the valid range. */
  monitorCount: number;
  /** The display's Win32 device name, e.g. `\\.\DISPLAY9`. */
  monitorDevice: string;
}

export type DesktopCapture = DesktopWindowCapture | DesktopMonitorCapture;

export type DesktopFocusTarget =
  | { kind: 'window'; title: string }
  | { kind: 'windowId'; id: string };

/** The one window a focus target resolves to, named in the focus approval. */
export interface FoundWindow {
  id: string;
  title: string;
  pid: number;
  processName: string;
}

/** `listWindows` result: usable windows, plus named entries skipped as malformed. */
export interface WindowListing {
  windows: DesktopWindow[];
  /** Human-readable, model-facing reasons — one per dropped row. */
  skipped: string[];
}

export interface DesktopClickOptions {
  /** 'left' | 'right' | 'middle'. Default 'left'. */
  button?: 'left' | 'right' | 'middle';
  /** 1 = click, 2 = double-click. Default 1. */
  clicks?: number;
}

/** Click result facts; reports a successful click only when focus or cursor movement confirms the action. */
export interface DesktopClickResult {
  /** The focused control's window class before the click ('' when unreadable). */
  focusBefore: string;
  /** The focused control's window class after the click ('' when unreadable). */
  focusAfter: string;
  /**
   * Which control held focus, by HWND — the only reliable identity, because two
   * fields in one dialog share a class (Word's "Find what" and "Replace with"
   * are both `Edit`). Absent when the driver could not read it.
   */
  focusBeforeHwnd?: string;
  focusAfterHwnd?: string;
  /** Why focus could not be read after the click, when it could not. */
  focusReason?: string;
  /** Where the cursor really is, in physical pixels (absent when unreadable). */
  cursor?: DesktopPoint;
  /** False when the cursor is more than 2 px from the point the click aimed at. */
  cursorOk?: boolean;
}

export interface DesktopDriver {
  /**
   * List top-level windows, plus any the driver reported but this layer refused
   * to describe. `skipped` exists so a malformed row cannot vanish: the tool
   * layer appends it to the result, so the model is told a window is there with
   * unreadable geometry instead of being shown a list that quietly lost it.
   */
  listWindows(): Promise<WindowListing>;
  /** Captures a window or monitor and binds the approved target; monitor indices are ordinals and out-of-range values are refused, never widened to the virtual desktop. */
  capture(target: DesktopCaptureTarget): Promise<DesktopCapture>;
  /**
   * Resolve a target to exactly one window without focusing it. A title that
   * matches several windows is refused with the candidates listed.
   */
  findWindow(target: DesktopFocusTarget): Promise<FoundWindow>;
  /** Focus + approve a window as the control target (binds HWND+pid). */
  focusWindow(target: DesktopFocusTarget): Promise<DesktopWindow>;
  /**
   * Move the cursor. `x`,`y` are in the model's `coordSpace` (image_px or
   * norm_1000); the driver converts to physical pixels via the capture's frame.
   */
  moveMouse(x: number, y: number, captureId: string, coordSpace?: CoordSpace): Promise<void>;
  click(
    x: number,
    y: number,
    opts: DesktopClickOptions,
    captureId: string,
    coordSpace?: CoordSpace,
  ): Promise<DesktopClickResult>;
  drag(
    from: DesktopPoint,
    to: DesktopPoint,
    captureId: string,
    coordSpace?: CoordSpace,
  ): Promise<void>;
  scroll(
    x: number,
    y: number,
    delta: DesktopPoint,
    captureId: string,
    coordSpace?: CoordSpace,
  ): Promise<void>;
  /** Type text (KEYEVENTF_UNICODE). `consequential` is a tool-layer hint. */
  typeText(text: string): Promise<void>;
  /**
   * Press a chord of key names (e.g. `['ctrl','c']`). System chords (`win+*`,
   * `alt+f4`, `ctrl+alt+*`) are never auto-approved; one the user approved at
   * the tool layer is forwarded like any other chord.
   */
  press(keys: readonly string[]): Promise<void>;
  /** Dispose the driver process. Idempotent; sends "release all" first (B3). */
  dispose(): Promise<void>;
}
