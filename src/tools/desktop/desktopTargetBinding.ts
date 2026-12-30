/**
 * Target binding and window queries, split out of PowerShellDesktopDriver to
 * keep that class under the lint line cap. Everything here turns a transport
 * response into driver state or a typed result; the driver keeps sole
 * ownership of its state and hands it over through the context interfaces.
 */
import { z } from 'zod';
import {
  assertMonitorIndex,
  type DesktopCapture,
  type DesktopFocusTarget,
  type DesktopWindow,
  type FoundWindow,
  type WindowListing,
} from './DesktopDriver';
import type { CaptureFrame } from './coordinateTransform';
import {
  num,
  optNum,
  readCaptureFrame,
  readMonitorMetadata,
  readWindowRect,
  requireTargetRect,
  str,
  targetFieldsFor,
} from './driverProtocol';
import {
  focusDisabledRefusal,
  focusMovedRefusal,
  type ApprovedWindow,
  type DesktopPolicy,
  type TargetWindowGate,
} from './targetWindowGate';
import type { DesktopTransport } from './PowerShellTransport';

const recordSchema = z.record(z.string(), z.unknown());

function toRecord(value: unknown): Record<string, unknown> {
  const parsed = recordSchema.safeParse(value);
  return parsed.success ? parsed.data : {};
}

/** A capture the driver has bound: its pixel frame + (for windows) its approval. */
export interface CaptureRecord {
  frame: CaptureFrame;
  kind: 'window' | 'monitor';
  approved?: ApprovedWindow;
}

/**
 * Everything bindCapture touches on the driver. Built per call so the driver
 * keeps sole ownership of its state; `policy` is the driver's reconciling
 * currentPolicy(), `nextCaptureId` allocates the `cap-N` id.
 */
interface CaptureBindContext {
  readonly transport: DesktopTransport;
  readonly gate: TargetWindowGate;
  readonly captures: Map<string, CaptureRecord>;
  readonly policy: () => DesktopPolicy;
  readonly approved: () => ApprovedWindow | undefined;
  readonly nextCaptureId: () => string;
  setApproved(target: ApprovedWindow | undefined): void;
  setLastCaptureId(captureId: string): void;
}

/** The focus-half of the same hand-over: `clearBindings` drops approval + captures + gate together. */
interface FocusBindContext {
  readonly transport: DesktopTransport;
  readonly gate: TargetWindowGate;
  readonly policy: () => DesktopPolicy;
  setApproved(target: ApprovedWindow | undefined): void;
  clearBindings(): void;
}

/**
 * B2 / pid-reuse: refuse to approve a target whose process start time could
 * not be read. The driver's Test-Target backstop only runs the pid-reuse
 * check when start_time > 0, so approving a target with an unreadable start
 * time would silently disable the protection. Refusing is the safe default —
 * an elevated or system process we cannot verify is not approved.
 */
function requireReadableStartTime(startTime: number | undefined, title: string): void {
  if (startTime === undefined || startTime <= 0) {
    throw new Error(
      `cannot verify the process start time for "${title}" (unreadable — elevated or system process); ` +
        'refusing to approve a target whose pid-reuse protection cannot be bound',
    );
  }
}

/**
 * Send the capture op and bind its response: validate the frame, apply the
 * approval rules (B2 hard refusals, rebind-only-without-approval), register
 * the frame in the driver's capture map, and return the DesktopCapture.
 */
export async function bindCapture(
  ctx: CaptureBindContext,
  target: { kind: 'window'; title: string } | { kind: 'monitor'; index: number },
  opts: { allowNewApproval?: boolean } = {},
): Promise<DesktopCapture> {
  // Enforced here as well as at the tool layer: a direct driver call must not
  // be able to reach the transport with `0.5` or `-1` and let PowerShell's
  // `[int]` cast pick a different display than the caller (and the user who
  // approved a capture) intended.
  if (target.kind === 'monitor') assertMonitorIndex(target.index);
  const op =
    target.kind === 'window'
      ? { op: 'capture', kind: 'window', title: target.title }
      : { op: 'capture', kind: 'monitor', index: target.index };
  const r = await ctx.transport.send(op);
  const frame = readCaptureFrame(r);
  const png = Buffer.from(str(r['png_base64']), 'base64');
  // Checked only AFTER the target-identity refusals below: a VS Code fork, a
  // UAC window, or a different HWND must still be named as the reason, even
  // when the driver also failed to produce pixels. A payload defect must never
  // mask a security refusal.
  const requireImage = (): void => {
    if (png.length === 0) {
      throw new Error(
        `desktop_capture: the driver returned an empty image for a ${target.kind} capture`,
      );
    }
  };
  const captureId = ctx.nextCaptureId();
  if (target.kind === 'window') {
    const startTime = optNum(r['process_start_time']);
    requireReadableStartTime(startTime, str(r['title']));
    const windowRect = readWindowRect(r['rect']);
    if (!windowRect) {
      throw new Error(
        `desktop_capture: the driver returned malformed geometry for "${str(r['title'])}"; ` +
          'cannot bind a control target whose rect is unknown',
      );
    }
    const approved: ApprovedWindow = {
      hwnd: str(r['hwnd']),
      pid: num(r['pid']),
      title: str(r['title']),
      className: str(r['class']),
      processName: str(r['process_name']),
      rect: windowRect,
      ...(startTime !== undefined ? { processStartTime: startTime } : {}),
    };
    // B2: the hard refusal (VS Code / UAC / taskbar) happens here, even though
    // the user already approved the capture — it overrides the approval.
    // Without a fresh user approval a capture may only re-bind the window that
    // is already approved — otherwise a capture would silently approve any
    // window for input, bypassing desktop_focus_window's prompt.
    if (!opts.allowNewApproval && approved.hwnd !== ctx.approved()?.hwnd) {
      throw new Error(
        `"${approved.title}" is not the approved target window; approve it first (desktop_focus_window)`,
      );
    }
    const gateResult = ctx.gate.approve(approved, ctx.policy());
    if (!gateResult.ok) throw new Error(gateResult.reason);
    requireImage();
    ctx.setApproved(approved);
    ctx.captures.set(captureId, { frame, kind: 'window', approved });
    ctx.setLastCaptureId(captureId);
    return {
      captureId,
      kind: 'window',
      png,
      width: frame.imageWidth,
      height: frame.imageHeight,
      captureWidth: frame.captureWidth,
      captureHeight: frame.captureHeight,
      // `dpi_scale` is the one driver number that is NOT validated: it is
      // informational only. The coordinate transform uses the capture frame
      // (capture/image sizes + origin), never this value (B6), so a defaulted
      // 0 cannot misplace input — it would only print `dpi_scale=0`. If a
      // future phase makes it a term in any calculation, it must move to a
      // validating reader in driverProtocol.ts first.
      // Informational only — see the window-capture note above.
      dpiScale: num(r['dpi_scale']),
      origin: { x: frame.originX, y: frame.originY },
      approvedHwnd: approved.hwnd,
      approvedPid: approved.pid,
      title: approved.title,
    };
  }
  // Past the window branch `target` is a monitor request, so the metadata is
  // read unconditionally: a monitor capture that cannot name its display is a
  // refusal, never a frame with unknown identity.
  const monitor = readMonitorMetadata(r, target.index, str(r['monitor_device']));
  requireImage();
  ctx.captures.set(captureId, { frame, kind: 'monitor' });
  ctx.setLastCaptureId(captureId);
  return {
    captureId,
    kind: 'monitor',
    png,
    width: frame.imageWidth,
    height: frame.imageHeight,
    captureWidth: frame.captureWidth,
    captureHeight: frame.captureHeight,
    dpiScale: num(r['dpi_scale']),
    origin: { x: frame.originX, y: frame.originY },
    monitorIndex: monitor.index,
    monitorCount: monitor.count,
    monitorDevice: monitor.device,
  };
}

/**
 * Send the focus op and bind its response: a moved or disabled foreground
 * drops every binding (the old approval no longer names the window that is
 * on top), otherwise the found window becomes the approved target.
 */
export async function bindFocusWindow(
  ctx: FocusBindContext,
  target: DesktopFocusTarget,
): Promise<DesktopWindow> {
  const r = await ctx.transport.send({ op: 'focus_window', ...targetFieldsFor(target) });
  const w = r['window'] !== undefined ? toRecord(r['window']) : r;
  if (r['focus'] === 'moved') {
    ctx.clearBindings();
    const foreground = toRecord(r['foreground']);
    throw new Error(focusMovedRefusal(w, foreground));
  }
  if (r['focus'] === 'disabled') {
    ctx.clearBindings();
    const popup = toRecord(r['popup']);
    throw new Error(focusDisabledRefusal(w, popup));
  }
  const startTime = optNum(w['process_start_time']);
  requireReadableStartTime(startTime, str(w['title']));
  const rect = requireTargetRect(w['rect'], str(w['title']));
  const approved: ApprovedWindow = {
    hwnd: str(w['id']),
    pid: num(w['pid']),
    title: str(w['title']),
    className: str(w['class']),
    processName: str(w['process_name']),
    rect,
    ...(startTime !== undefined ? { processStartTime: startTime } : {}),
  };
  const gateResult = ctx.gate.approve(approved, ctx.policy());
  if (!gateResult.ok) throw new Error(gateResult.reason);
  ctx.setApproved(approved);
  return { id: approved.hwnd, title: approved.title, rect: approved.rect };
}

/** Read the visible-window list; a protocol break is an error, never an empty desktop. */
export async function readWindowListing(transport: DesktopTransport): Promise<WindowListing> {
  const r = await transport.send({ op: 'list_windows' });
  if (!Array.isArray(r['windows'])) {
    // A missing/renamed field is a protocol break, not an empty desktop.
    // Reporting "no visible windows" would send the model off to relaunch
    // something that is already on screen.
    throw new Error(
      'desktop_windows: the desktop driver returned no window list (protocol mismatch); ' +
        'retry, and if it persists the bundled driver does not match this build',
    );
  }
  const windows = r['windows'];
  const out: DesktopWindow[] = [];
  const skipped: string[] = [];
  for (const rawWindow of windows) {
    const w = toRecord(rawWindow);
    const id = str(w['id']);
    const title = str(w['title']);
    if (id === '' || title === '') continue; // no title => not a usable target (driver's own filter)
    const rect = readWindowRect(w['rect']);
    // A malformed item is NAMED IN THE RESULT, not merely logged: a list that
    // quietly lost a window is a quieter version of the 0×0 row it replaces.
    if (!rect) {
      skipped.push(`"${title}" (HWND ${id}) had malformed geometry and was skipped`);
      continue;
    }
    out.push({ id, title, rect });
  }
  return { windows: out, skipped };
}

/** Look up one window by the caller's focus target. */
export async function readFoundWindow(
  transport: DesktopTransport,
  target: DesktopFocusTarget,
): Promise<FoundWindow> {
  const r = await transport.send({ op: 'find_window', ...targetFieldsFor(target) });
  const w = toRecord(r['window']);
  const found = { id: str(w['id']), title: str(w['title']), pid: num(w['pid']) };
  return { ...found, processName: str(w['process_name']) };
}
