/** Long-lived desktop driver wrapper: binds approvals to captures, transforms coordinates, and checks targets before IPC; PowerShell rechecks before input. On teardown it releases held inputs before killing the child. */
import { sleepOrThrow } from '../../util/abortableSleep';
import {
  fromPhysical,
  toPhysical,
  type CoordSpace,
  type PhysicalPoint,
} from './coordinateTransform';
import {
  DENY_VSCODE,
  TargetWindowGate,
  policyRefusalFor,
  revokeRefusedCodeTargets,
  type ApprovedWindow,
  type DesktopPolicy,
} from './targetWindowGate';
import type {
  DesktopCapture,
  DesktopClickOptions,
  DesktopClickResult,
  DesktopDriver,
  DesktopFocusTarget,
  DesktopPoint,
  DesktopWindow,
  DesktopZoomRegion,
  DesktopZoomResult,
  FoundWindow,
  WindowListing,
} from './DesktopDriver';
import { normalizeChordKeys } from './DesktopDriver';
import {
  bindCapture,
  bindFocusWindow,
  readFoundWindow,
  readWindowListing,
  type CaptureRecord,
} from './desktopTargetBinding';
import {
  identityFields,
  num,
  optNum,
  readCaptureFrame,
  readClickResult,
  str,
} from './driverProtocol';
import { PowerShellTransport, type DesktopTransport } from './PowerShellTransport';

/** Owns the desktop approval gate and coordinate transform; policy stays a live getter so revocation is applied on the next input. */
export class PowerShellDesktopDriver implements DesktopDriver {
  private readonly gate = new TargetWindowGate();
  private readonly captures = new Map<string, CaptureRecord>();
  private captureCounter = 0;
  /** The currently approved control target (set by focus/capture). */
  private approved: ApprovedWindow | undefined;
  /**
   * Held inputs, tracked per input (R4 / Neon fix 3) so one keyUp or mouseUp
   * never strands the others. `releaseAll()` is a zero-spawn no-op only while
   * both are empty, so a turn-end call on a turn that never used desktop input
   * never spawns PowerShell (Neon note 3). Cleared by mouseUp/keyUp/
   * releaseAll/dispose.
   */
  private readonly heldKeys = new Set<string>();
  /** The button mouseDown put down ('' while no button is held). */
  private heldMouseButton = '';
  /** The most recent capture_id, so `cursorPosition()` can default to it. */
  private lastCaptureId: string | undefined;
  /** Live policy source. Deny-by-default when nothing is bound (no config read here). */
  private policyGetter: () => DesktopPolicy;

  constructor(
    private readonly transport: DesktopTransport = new PowerShellTransport(),
    policy: () => DesktopPolicy = () => DENY_VSCODE,
  ) {
    this.policyGetter = policy;
  }

  /** Bind (or rebind) the live policy source. Never stores a Boolean. */
  setPolicySource(policy: () => DesktopPolicy): void {
    this.policyGetter = policy;
  }

  /**
   * Read the live policy and reconcile the held state against it: the Code
   * approval and capture records it now refuses are dropped, nothing else
   * (`revokeRefusedCodeTargets` holds the rule and its reasons).
   */
  private currentPolicy(): DesktopPolicy {
    const policy = this.policyGetter();
    if (revokeRefusedCodeTargets(this.approved, this.captures, policy)) {
      this.approved = undefined;
      this.gate.clear();
    }
    return policy;
  }

  /** Returns the driver-owned approved target after reconciling live policy, so approval prompts match the gate's current decision. */
  approvedTarget(): ApprovedWindow | undefined {
    this.currentPolicy();
    return this.approved;
  }

  /**
   * Read-only view of the target a `capture_id` is bound to (undefined for a
   * monitor capture, which has no target). The coordinate tools' confirmation
   * prompt names THIS window — the one the call will act on — not whatever
   * happens to be approved now.
   */
  captureTarget(captureId: string): ApprovedWindow | undefined {
    this.currentPolicy();
    return this.captures.get(captureId)?.approved;
  }

  async listWindows(): Promise<WindowListing> {
    return readWindowListing(this.transport);
  }

  /**
   * True when a window-capture request for `title` is already covered by the
   * current approval (the approved window's title contains it). The tool layer
   * prompts when this is false; `capture` then refuses to bind a different HWND
   * unless the caller says the user approved a new target.
   */
  coversTitle(title: string): boolean {
    this.currentPolicy();
    const t = title.toLowerCase();
    return this.approved !== undefined && t !== '' && this.approved.title.toLowerCase().includes(t);
  }

  async capture(
    target: { kind: 'window'; title: string } | { kind: 'monitor'; index: number },
    opts: { allowNewApproval?: boolean } = {},
  ): Promise<DesktopCapture> {
    // The binding rules (B2 refusals, rebind-only-without-approval) and frame
    // validation live in desktopCapture.ts so this class stays under the line
    // cap; the driver keeps sole ownership of the state the context hands over.
    return bindCapture(
      {
        transport: this.transport,
        gate: this.gate,
        captures: this.captures,
        policy: () => this.currentPolicy(),
        approved: () => this.approved,
        nextCaptureId: () => `cap-${++this.captureCounter}`,
        setApproved: (approved) => {
          this.approved = approved;
        },
        setLastCaptureId: (captureId) => {
          this.lastCaptureId = captureId;
        },
      },
      target,
      opts,
    );
  }

  async findWindow(target: DesktopFocusTarget): Promise<FoundWindow> {
    return readFoundWindow(this.transport, target);
  }

  async focusWindow(target: DesktopFocusTarget): Promise<DesktopWindow> {
    return bindFocusWindow(
      {
        transport: this.transport,
        gate: this.gate,
        policy: () => this.currentPolicy(),
        setApproved: (approved) => {
          this.approved = approved;
        },
        clearBindings: () => {
          this.approved = undefined;
          this.captures.clear();
          this.gate.clear();
        },
      },
      target,
    );
  }

  private async resolvePoint(
    captureId: string,
    coordSpace: CoordSpace | undefined,
    cx: number,
    cy: number,
  ): Promise<{ physical: PhysicalPoint; approved: ApprovedWindow }> {
    const record = this.captures.get(captureId);
    if (!record) {
      throw new Error(
        `unknown capture_id "${captureId}"; call desktop_capture first (a capture for a target the ` +
          'policy no longer allows is dropped, so a stale id can also mean the target was revoked)',
      );
    }
    if (record.kind === 'monitor' || !record.approved) {
      throw new Error(
        'coordinate actions require a window capture; capture the target window first',
      );
    }
    const physical = toPhysical(record.frame, coordSpace ?? 'image_px', cx, cy);
    const fg = await this.transport.send({ op: 'foreground' });
    // Policy re-checked per input (plan Phase 3 item 3): a capture taken while
    // the editor opt-in was on must not survive its revocation. `record.approved`
    // is the window THIS capture bound, so the check is against that window even
    // when it is no longer the last-approved one.
    const gateResult = this.gate.checkAgainst(
      record.approved,
      str(fg['hwnd']),
      physical,
      this.currentPolicy(),
    );
    if (!gateResult.ok) throw new Error(gateResult.reason);
    return { physical, approved: record.approved };
  }

  async moveMouse(x: number, y: number, captureId: string, coordSpace?: CoordSpace): Promise<void> {
    const { physical, approved } = await this.resolvePoint(captureId, coordSpace, x, y);
    await this.transport.send({
      op: 'move',
      x: physical.x,
      y: physical.y,
      ...identityFields(approved),
    });
  }

  async click(
    x: number,
    y: number,
    opts: DesktopClickOptions,
    captureId: string,
    coordSpace?: CoordSpace,
  ): Promise<DesktopClickResult> {
    const clicks = opts.clicks ?? 1;
    if (clicks !== 1 && clicks !== 2 && clicks !== 3) {
      throw new Error(`desktop_click: clicks must be 1, 2 or 3 (got ${clicks})`);
    }
    const { physical, approved } = await this.resolvePoint(captureId, coordSpace, x, y);
    const r = await this.transport.send({
      op: 'click',
      x: physical.x,
      y: physical.y,
      button: opts.button ?? 'left',
      clicks,
      ...(opts.modifiers ? { modifiers: normalizeChordKeys(opts.modifiers, true) } : {}),
      ...identityFields(approved),
    });
    return readClickResult(r, physical);
  }

  async drag(
    from: DesktopPoint,
    to: DesktopPoint,
    captureId: string,
    coordSpace?: CoordSpace,
    opts?: { modifiers?: readonly string[] },
  ): Promise<void> {
    const a = await this.resolvePoint(captureId, coordSpace, from.x, from.y);
    const b = await this.resolvePoint(captureId, coordSpace, to.x, to.y);
    await this.transport.send({
      op: 'drag',
      from_x: a.physical.x,
      from_y: a.physical.y,
      to_x: b.physical.x,
      to_y: b.physical.y,
      ...(opts?.modifiers ? { modifiers: normalizeChordKeys(opts.modifiers, true) } : {}),
      ...identityFields(a.approved),
    });
  }

  async scroll(
    x: number,
    y: number,
    delta: DesktopPoint,
    captureId: string,
    coordSpace?: CoordSpace,
    opts?: { modifiers?: readonly string[] },
  ): Promise<void> {
    const { physical, approved } = await this.resolvePoint(captureId, coordSpace, x, y);
    await this.transport.send({
      op: 'scroll',
      x: physical.x,
      y: physical.y,
      delta_x: delta.x,
      delta_y: delta.y,
      ...(opts?.modifiers ? { modifiers: normalizeChordKeys(opts.modifiers, true) } : {}),
      ...identityFields(approved),
    });
  }

  async typeText(text: string): Promise<void> {
    const approved = this.requireApproved();
    await this.transport.send({ op: 'type', text, ...identityFields(approved) });
  }

  /**
   * Press a chord. Keys are normalized here with side-specific modifiers
   * KEPT (rctrl/ralt/rshift/rwin survive for the PowerShell side virtual
   * keys), `+`-joined elements are split, and `repeat` (1-100) sends the
   * whole chord that many times.
   */
  async press(keys: readonly string[], opts?: { repeat?: number }): Promise<void> {
    const approved = this.requireApproved();
    await this.transport.send({
      op: 'press',
      keys: normalizeChordKeys(keys, true),
      ...(opts?.repeat !== undefined ? { repeat: opts.repeat } : {}),
      ...identityFields(approved),
    });
  }

  /** R3: put a chord down and leave it there; keyUp (or releaseAll/teardown) releases it. */
  async keyDown(keys: readonly string[]): Promise<void> {
    const approved = this.requireApproved();
    const normalized = normalizeChordKeys(keys, true);
    await this.transport.send({
      op: 'key_down',
      keys: normalized,
      ...identityFields(approved),
    });
    for (const key of normalized) this.heldKeys.add(key);
  }

  /** R3: release a held chord. No policy re-check: a revoked target must still release the keys it holds. */
  async keyUp(keys: readonly string[]): Promise<void> {
    const approved = this.approvedForRelease();
    const normalized = normalizeChordKeys(keys, true);
    await this.transport.send({
      op: 'key_up',
      keys: normalized,
      ...identityFields(approved),
    });
    for (const key of normalized) this.heldKeys.delete(key);
  }

  /**
   * R3: hold a chord for `ms`. keyDown returns at once, the wait is a
   * TypeScript AbortSignal-aware timer — never a Start-Sleep inside the
   * driver, so the 60 s request timeout cannot be hit — and keyUp runs in
   * `finally`, so cancel releases the keys at once.
   */
  async holdKey(keys: readonly string[], ms: number, signal?: AbortSignal): Promise<void> {
    await this.keyDown(keys);
    try {
      await sleepOrThrow(ms, signal, () => new Error('desktop hold-key wait was aborted'));
    } catch (err) {
      // The abort releases the chord at once (R3) and its error wins even
      // when the release itself fails (Neon fix 5): a failed key_up must
      // never mask why the hold ended.
      try {
        await this.keyUp(keys);
      } catch {
        // The wait's error is what the caller asked for; the release failure
        // is noted but never replaces it.
      }
      throw err;
    }
    // The wait completed normally: release the chord; a failed release
    // surfaces here (no abort to protect).
    await this.keyUp(keys);
  }

  /** R4/R7: press the left button at the CURRENT cursor and leave it down. */
  async mouseDown(): Promise<void> {
    const approved = this.requireApproved();
    await this.transport.send({ op: 'mouse_down', button: 'left', ...identityFields(approved) });
    this.heldMouseButton = 'left';
  }

  /** R4/R7: release the left button at the CURRENT cursor. */
  async mouseUp(): Promise<void> {
    const approved = this.approvedForRelease();
    await this.transport.send({ op: 'mouse_up', button: 'left', ...identityFields(approved) });
    this.heldMouseButton = '';
  }

  /**
   * R4/Neon note 3: release everything this driver put down. A zero-spawn
   * no-op when nothing is held, so a turn-end call on a turn that never used
   * desktop input never spawns PowerShell.
   */
  async releaseAll(): Promise<void> {
    // Neon fix 3: only when NOTHING is held — one keyUp or mouseUp must not
    // strand the other inputs (they stay tracked until their own release).
    if (this.heldKeys.size === 0 && this.heldMouseButton === '') return;
    this.heldKeys.clear();
    this.heldMouseButton = '';
    await this.transport.send({ op: 'release_all' });
  }

  /** R7: click at the CURRENT cursor. The driver echoes the pre-click cursor as the aim, so the landing can still be checked. */
  async clickAtCursor(opts: DesktopClickOptions): Promise<DesktopClickResult> {
    const clicks = opts.clicks ?? 1;
    if (clicks !== 1 && clicks !== 2 && clicks !== 3) {
      throw new Error(`desktop_click: clicks must be 1, 2 or 3 (got ${clicks})`);
    }
    const approved = this.requireApproved();
    const r = await this.transport.send({
      op: 'click',
      at_cursor: true,
      button: opts.button ?? 'left',
      clicks,
      ...(opts.modifiers ? { modifiers: normalizeChordKeys(opts.modifiers, true) } : {}),
      ...identityFields(approved),
    });
    // Without the echoed aim there is nothing to compare the landing against:
    // the match flag stays absent instead of claiming a match it cannot check.
    const aimX = optNum(r['aim_x']);
    const aimY = optNum(r['aim_y']);
    if (aimX === undefined || aimY === undefined) {
      const result = readClickResult(r, { x: 0, y: 0 });
      delete result.cursorOk;
      return result;
    }
    return readClickResult(r, { x: aimX, y: aimY });
  }

  /** R7: scroll at the CURRENT cursor. */
  async scrollAtCursor(
    delta: DesktopPoint,
    opts?: { modifiers?: readonly string[] },
  ): Promise<void> {
    const approved = this.requireApproved();
    await this.transport.send({
      op: 'scroll',
      at_cursor: true,
      delta_x: delta.x,
      delta_y: delta.y,
      ...(opts?.modifiers ? { modifiers: normalizeChordKeys(opts.modifiers, true) } : {}),
      ...identityFields(approved),
    });
  }

  /**
   * R7: the cursor position in the capture's image-pixel space, mapped back
   * from physical pixels with `fromPhysical`. Without any capture there is no
   * space to report in, so the call refuses with a clear message.
   */
  async cursorPosition(capId?: string): Promise<DesktopPoint> {
    const id = capId ?? this.lastCaptureId;
    if (id === undefined) {
      throw new Error('desktop_cursor_position: no capture exists; call desktop_capture first');
    }
    // Neon fix 8: reconcile the live policy first — a capture for a target the
    // policy now refuses is dropped, so a revoked capture can never be read.
    this.currentPolicy();
    const record = this.captures.get(id);
    if (!record) {
      throw new Error(
        `unknown capture_id "${id}"; call desktop_capture first (a capture for a target the ` +
          'policy no longer allows is dropped, so a stale id can also mean the target was revoked)',
      );
    }
    const pos = await this.transport.send({ op: 'cursor_position' });
    const x = pos['x'];
    const y = pos['y'];
    if (typeof x !== 'number' || typeof y !== 'number') {
      throw new Error(
        'desktop_cursor_position: the driver returned no cursor position (protocol mismatch)',
      );
    }
    return fromPhysical(record.frame, 'image_px', x, y);
  }

  /**
   * R7: an image of a region at higher detail. The region is in the capture's
   * image-pixel space, converted to physical pixels before the driver crops it
   * (the crop happens before any downscale). Read-only: no approval needed,
   * and a monitor capture works too.
   */
  async zoom(region: DesktopZoomRegion, captureId: string): Promise<DesktopZoomResult> {
    if (!Array.isArray(region) || region.length !== 4) {
      throw new Error('desktop_zoom: region must be [x0, y0, x1, y1]');
    }
    for (const value of region) {
      if (!Number.isFinite(value)) {
        throw new Error(`desktop_zoom: region must be finite numbers (got ${region.join(',')})`);
      }
    }
    const [x0, y0, x1, y1] = region;
    if (!(x1 > x0 && y1 > y0)) {
      throw new Error(
        `desktop_zoom: region must satisfy x1 > x0 and y1 > y0 (got ${x0},${y0},${x1},${y1})`,
      );
    }
    // Neon fix 8: reconcile the live policy first — a capture for a target the
    // policy now refuses is dropped, so a revoked capture can never be read.
    this.currentPolicy();
    const record = this.captures.get(captureId);
    if (!record) {
      throw new Error(
        `unknown capture_id "${captureId}"; call desktop_capture first (a capture for a target the ` +
          'policy no longer allows is dropped, so a stale id can also mean the target was revoked)',
      );
    }
    const a = toPhysical(record.frame, 'image_px', x0, y0);
    const b = toPhysical(record.frame, 'image_px', x1, y1);
    const r = await this.transport.send({ op: 'zoom', x0: a.x, y0: a.y, x1: b.x, y1: b.y });
    const frame = readCaptureFrame(r);
    const png = Buffer.from(str(r['png_base64']), 'base64');
    if (png.length === 0) {
      throw new Error('desktop_zoom: the driver returned an empty image');
    }
    return {
      png,
      width: frame.imageWidth,
      height: frame.imageHeight,
      captureWidth: frame.captureWidth,
      captureHeight: frame.captureHeight,
      origin: { x: frame.originX, y: frame.originY },
      dpiScale: num(r['dpi_scale']),
    };
  }

  /**
   * The approved target for a RELEASE op (keyUp/mouseUp): no live-policy
   * re-check, because a revoked target must still be able to release what it
   * holds — the refusal would strand the input until turn-end cleanup.
   */
  private approvedForRelease(): ApprovedWindow {
    const target = this.approved;
    if (!target) {
      throw new Error(
        'no approved target window; call desktop_focus_window or desktop_capture first',
      );
    }
    return target;
  }

  private requireApproved(): ApprovedWindow {
    const target = this.approved;
    if (!target) {
      throw new Error(
        'no approved target window; call desktop_focus_window or desktop_capture first',
      );
    }
    // The current-target path (type/press) re-applies the live policy too:
    // approval alone is not proof the target is still allowed. The local copy is
    // checked, not `this.approved`, because reading the policy may itself drop
    // the approval — the caller still gets the reason naming the refused window,
    // not a bare "no approved target" that hides what was revoked.
    const reason = policyRefusalFor(target, this.currentPolicy());
    if (reason) throw new Error(reason);
    return target;
  }

  /** Dispose: release-all, wait for the ack, kill the child, one-shot backstop (B3). */
  async dispose(): Promise<void> {
    this.gate.clear();
    this.approved = undefined;
    this.captures.clear();
    // The transport's dispose op released everything the ps1 still tracked;
    // the held state must not claim input is held after that (R4).
    this.heldKeys.clear();
    this.heldMouseButton = '';
    await this.transport.dispose();
  }
}

// shared resource: one PowerShell host per host, disposed in deactivate().
let singleton: PowerShellDesktopDriver | undefined;

/** Extension-host singleton; receives live policy as a getter so the driver stays free of VS Code and config access while keeping one gate. */
export function getDesktopDriver(policy?: () => DesktopPolicy): PowerShellDesktopDriver {
  if (!singleton) singleton = new PowerShellDesktopDriver();
  if (policy) singleton.setPolicySource(policy);
  return singleton;
}
