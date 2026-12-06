/** Validates required desktop-driver response fields instead of defaulting missing values, returning a parsed value or a named error. */
import type { CaptureFrame, PhysicalPoint } from './coordinateTransform';
import type { DesktopClickResult, DesktopFocusTarget, DesktopWindow } from './DesktopDriver';

/** Optional/absent-tolerant reads for fields that genuinely may be missing. */
export const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
export const str = (v: unknown): string => (typeof v === 'string' ? v : '');
export const optNum = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);

/**
 * Read the capture frame the driver reports, validating instead of defaulting.
 * Every field here is a term in the image_px/norm_1000 -> physical transform, so
 * a defaulted `0` would silently misplace input (or divide by zero) rather than
 * fail. Origins may be negative (a monitor left of the primary); sizes may not.
 */
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isPositiveNum = (v: unknown): v is number => isFiniteNum(v) && v > 0;

export function readCaptureFrame(r: Record<string, unknown>): CaptureFrame {
  const rawOrigin = r['origin'];
  const originObj =
    typeof rawOrigin === 'object' && rawOrigin !== null && !Array.isArray(rawOrigin)
      ? rawOrigin
      : undefined;
  const captureWidth = r['capture_width'];
  const captureHeight = r['capture_height'];
  const imageWidth = r['image_width'];
  const imageHeight = r['image_height'];
  const originX = originObj && 'x' in originObj ? originObj.x : undefined;
  const originY = originObj && 'y' in originObj ? originObj.y : undefined;
  if (
    !isPositiveNum(captureWidth) ||
    !isPositiveNum(captureHeight) ||
    !isPositiveNum(imageWidth) ||
    !isPositiveNum(imageHeight) ||
    !isFiniteNum(originX) ||
    !isFiniteNum(originY)
  ) {
    throw new Error(
      'desktop_capture: the driver returned an incomplete capture frame ' +
        '(size or origin missing) — refusing to map coordinates onto an unknown pixel space',
    );
  }
  return { captureWidth, captureHeight, imageWidth, imageHeight, originX, originY };
}

/** Reads the nested window rectangle; origins may be negative but sizes must be positive, and malformed entries are dropped rather than defaulted. */
export function readWindowRect(raw: unknown): DesktopWindow['rect'] | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const x = 'x' in raw ? raw.x : undefined;
  const y = 'y' in raw ? raw.y : undefined;
  const width = 'width' in raw ? raw.width : undefined;
  const height = 'height' in raw ? raw.height : undefined;
  const ok =
    typeof x === 'number' &&
    typeof y === 'number' &&
    typeof width === 'number' &&
    typeof height === 'number' &&
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0;
  if (!ok) return undefined; // the caller names the skip; never a plausible 0x0
  return { x, y, width, height };
}

/**
 * The rect a focus target is bound to, in the same nested shape as list_windows.
 * The gate compares input points against it, so a defaulted 0×0 rect would bind a
 * target whose every point is "outside the approved window" — a real window, an
 * unfalsifiable refusal, and no hint that the driver never described its geometry.
 */
export function requireTargetRect(raw: unknown, title: string): DesktopWindow['rect'] {
  const rect = readWindowRect(raw);
  if (rect) return rect;
  throw new Error(
    `desktop_focus_window: the driver returned malformed geometry for "${title}"; ` +
      'cannot bind a target whose rect is unknown',
  );
}

/** Requires reported monitor metadata to match the requested display and available count; missing or inconsistent fields refuse instead of implying a successful capture. */
export function readMonitorMetadata(
  r: Record<string, unknown>,
  requested: number,
  device: string,
): { index: number; count: number; device: string } {
  const index = r['monitor_index'];
  const count = r['monitor_count'];
  const bad = (why: string): Error =>
    new Error(
      `desktop_capture: the driver returned unusable monitor metadata (${why}) — refusing to ` +
        'report a monitor capture whose selected display cannot be identified',
    );
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) {
    throw bad('monitor_index missing or not a whole number');
  }
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0) {
    throw bad('monitor_count missing, not a whole number, or zero');
  }
  if (index !== requested) {
    throw bad(`monitor_index ${index} is not the requested display ${requested}`);
  }
  if (index >= count) {
    throw bad(`monitor_index ${index} is outside the reported range of ${count} display(s)`);
  }
  if (device === '') throw bad('monitor_device is empty');
  return { index, count, device };
}

/**
 * The identity block every input op carries: the approved window's HWND, pid and
 * process start time. The driver re-checks all three at SendInput time, so a
 * pid that was reused while the model was deciding gets refused rather than hit.
 */
export function identityFields(approved: {
  hwnd: string;
  pid: number;
  processStartTime?: number;
}): Record<string, unknown> {
  return {
    expected_hwnd: approved.hwnd,
    expected_pid: approved.pid,
    expected_start_time: approved.processStartTime ?? 0,
  };
}

/** How a focus target is named on the wire: by title, or by HWND. */
export function targetFieldsFor(target: DesktopFocusTarget): Record<string, string> {
  return target.kind === 'window' ? { title: target.title } : { window_id: target.id };
}

/**
 * Read the click op's reply: what keyboard focus did, and where the cursor
 * really landed. Both are reported, never assumed — a click that lands on a
 * label or a control's border changes nothing, and the tool used to say
 * `Clicked` as if it had. Absent fields stay absent rather than becoming a
 * confident `''`: the tool text says it could not read focus.
 */
export function readClickResult(
  r: Record<string, unknown>,
  aimed: PhysicalPoint,
): DesktopClickResult {
  const cursorX = optNum(r['cursor_x']);
  const cursorY = optNum(r['cursor_y']);
  const reason = r['focus_reason'];
  const beforeHwnd = str(r['focus_before_hwnd']);
  const afterHwnd = str(r['focus_after_hwnd']);
  const cursor =
    cursorX !== undefined && cursorY !== undefined ? { x: cursorX, y: cursorY } : undefined;
  return {
    focusBefore: str(r['focus_before']),
    focusAfter: str(r['focus_after']),
    ...(beforeHwnd ? { focusBeforeHwnd: beforeHwnd } : {}),
    ...(afterHwnd ? { focusAfterHwnd: afterHwnd } : {}),
    ...(typeof reason === 'string' && reason ? { focusReason: reason } : {}),
    ...(cursor ? { cursor } : {}),
    // ±2 px: the driver normalises the aim to 65535ths of the virtual desktop,
    // which rounds, so a correct click can land a pixel off its aim.
    ...(cursor
      ? { cursorOk: Math.abs(cursor.x - aimed.x) <= 2 && Math.abs(cursor.y - aimed.y) <= 2 }
      : {}),
  };
}
