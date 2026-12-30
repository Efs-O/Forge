/**
 * Unit tests for the PowerShellDesktopDriver (B2/B3 gates) and the
 * desktop tool approval logic. No real mouse, no PowerShell process.
 */
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { PowerShellDesktopDriver } from '../../src/tools/desktop/PowerShellDesktopDriver';
import { isSystemChord, normalizeChordKeys } from '../../src/tools/desktop/DesktopDriver';
import type { DesktopTransport } from '../../src/tools/desktop/PowerShellTransport';

/** A fake transport that records all ops and can simulate responses. */
class FakeTransport implements DesktopTransport {
  sent: Record<string, unknown>[] = [];
  disposed = false;
  /** When set, every op with this name throws this message (release-failure tests). */
  failOp = '';
  failMessage = 'release blocked: UIPI';
  private responses: Record<string, Record<string, unknown>> = {};

  /** Register a response for an op name (matched by `op` field). */
  on(op: string, response: Record<string, unknown>): void {
    this.responses[op] = response;
  }

  async send(op: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.sent.push(op);
    const opName = String(op['op'] ?? '');
    if (this.failOp !== '' && opName === this.failOp) throw new Error(this.failMessage);
    return this.responses[opName] ?? { ok: true };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    // Model the real transport: dispose sends the `dispose` op, which the driver
    // handles as release-all (button-up + key-up for everything, B3).
    this.sent.push({ op: 'dispose' });
  }
}

/** Build a driver with a fake transport and a pre-bound capture. */
function makeDriver(transport: FakeTransport): PowerShellDesktopDriver {
  const driver = new PowerShellDesktopDriver(transport);
  // Simulate a window capture by calling the internal method via the public API.
  // We need to set up the capture record; do it via the transport response.
  transport.on('capture', {
    ok: true,
    png_base64: Buffer.from('fake').toString('base64'),
    capture_width: 800,
    capture_height: 600,
    image_width: 800,
    image_height: 600,
    origin: { x: 100, y: 100 },
    dpi_scale: 1.0,
    hwnd: '0x1234',
    pid: 9999,
    title: 'Test Window',
    class: 'TestWindowClass',
    process_name: 'testapp',
    process_start_time: 1700000000000,
    rect: { x: 100, y: 100, width: 800, height: 600 },
  });
  transport.on('foreground', { ok: true, hwnd: '0x1234', pid: 9999, title: 'Test Window' });
  return driver;
}

describe('isSystemChord', () => {
  it('detects win+any', () => {
    expect(isSystemChord(['win', 'r'])).toBe(true);
    expect(isSystemChord(['win', 'd'])).toBe(true);
    expect(isSystemChord(['win'])).toBe(true);
  });

  it('detects alt+f4', () => {
    expect(isSystemChord(['alt', 'f4'])).toBe(true);
  });

  it('detects ctrl+alt+any', () => {
    expect(isSystemChord(['ctrl', 'alt', 'delete'])).toBe(true);
    expect(isSystemChord(['ctrl', 'alt', 't'])).toBe(true);
  });

  it('does not flag normal chords', () => {
    expect(isSystemChord(['ctrl', 'c'])).toBe(false);
    expect(isSystemChord(['ctrl', 'v'])).toBe(false);
    expect(isSystemChord(['ctrl', 'z'])).toBe(false);
    expect(isSystemChord(['alt', 'tab'])).toBe(false);
    expect(isSystemChord(['shift', 'tab'])).toBe(false);
    expect(isSystemChord(['enter'])).toBe(false);
    expect(isSystemChord(['escape'])).toBe(false);
  });

  it('handles system chord names without case sensitivity', () => {
    expect(isSystemChord(['WIN', 'R'])).toBe(true);
    expect(isSystemChord(['Alt', 'F4'])).toBe(true);
    expect(isSystemChord(['Ctrl', 'Alt', 'Delete'])).toBe(true);
  });

  it('recognizes every R2 chord form: aliases, +-joined elements, side names', () => {
    expect(isSystemChord(['win+r'])).toBe(true);
    expect(isSystemChord(['ctrl+alt+delete'])).toBe(true);
    expect(isSystemChord(['alt+f4'])).toBe(true);
    expect(isSystemChord(['super', 'r'])).toBe(true);
    expect(isSystemChord(['rwin', 'd'])).toBe(true);
    expect(isSystemChord(['rctrl', 'ralt', 'delete'])).toBe(true);
  });
});

describe('normalizeChordKeys (R2)', () => {
  it('splits +-joined elements and keeps a lone + as the plus key', () => {
    expect(normalizeChordKeys(['ctrl+shift+t'])).toEqual(['ctrl', 'shift', 't']);
    expect(normalizeChordKeys(['ctrl++'])).toEqual(['ctrl', '+']);
    expect(normalizeChordKeys(['+'])).toEqual(['+']);
    expect(normalizeChordKeys(['ctrl+`'])).toEqual(['ctrl', '`']);
  });

  it('refuses empty tokens instead of sending a blank key', () => {
    expect(() => normalizeChordKeys(['ctrl+'])).toThrow(/chord element/);
    expect(() => normalizeChordKeys([''])).toThrow(/chord element/);
  });

  it('lowercases and folds every side modifier by default', () => {
    expect(normalizeChordKeys(['CTRL', 'Super'])).toEqual(['ctrl', 'win']);
    expect(normalizeChordKeys(['RCtrl', 'AltGr', 'Shift_R'])).toEqual(['ctrl', 'alt', 'shift']);
  });

  it('keepSides preserves rctrl/ralt/rshift/rwin for the driver', () => {
    expect(normalizeChordKeys(['rctrl', 'x'], true)).toEqual(['rctrl', 'x']);
    expect(normalizeChordKeys(['altgr'], true)).toEqual(['ralt']);
    expect(normalizeChordKeys(['rwin', 'd'], true)).toEqual(['rwin', 'd']);
  });
});

describe('PowerShellDesktopDriver B2 gate', () => {
  it('refuses input when the foreground window is not the approved target', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);

    // Bind a capture (this approves the window).
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });

    // Now simulate the foreground changing to a different window.
    transport.on('foreground', { ok: true, hwnd: '0x9999', pid: 1111, title: 'Other Window' });

    // A click should be refused by the gate.
    await expect(driver.click(10, 10, {}, 'cap-1')).rejects.toThrow(
      /foreground window is not the approved target/,
    );
  });

  it('refuses input when the point is outside the approved rect', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });

    // The window rect is (100,100,800,600) → valid range x:[100,900) y:[100,700).
    // A point at physical (50, 50) is outside.
    // In image_px with 1:1 mapping, image (0,0) → physical (100,100) which is inside.
    // To get outside, use a large coordinate: image (900, 0) → physical (1000, 100) which is outside x.
    await expect(driver.click(900, 0, {}, 'cap-1')).rejects.toThrow(/outside the approved window/);
  });

  it('refuses coordinate actions on a monitor capture', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    transport.on('capture', {
      ok: true,
      png_base64: Buffer.from('fake').toString('base64'),
      capture_width: 1920,
      capture_height: 1080,
      image_width: 1920,
      image_height: 1080,
      origin: { x: 0, y: 0 },
      dpi_scale: 1.0,
      hwnd: null,
      pid: null,
      title: 'monitor',
      class: '',
      process_name: '',
      process_start_time: null,
      rect: { x: 0, y: 0, width: 1920, height: 1080 },
      monitor_index: 0,
      monitor_count: 1,
      monitor_device: '\\\\.\\DISPLAY1',
    });
    await driver.capture({ kind: 'monitor', index: 0 });

    // Coordinate actions require a window capture.
    await expect(driver.click(100, 100, {}, 'cap-1')).rejects.toThrow(
      /coordinate actions require a window capture/,
    );
  });
});

describe('PowerShellDesktopDriver click result', () => {
  it('carries what the click did to keyboard focus and where the cursor landed', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    // image (10,10) on a 1:1 frame with origin (100,100) aims at physical (110,110).
    transport.on('click', {
      ok: true,
      focus_before: 'Edit',
      focus_after: 'Edit',
      focus_before_hwnd: '262154',
      focus_after_hwnd: '262402',
      cursor_x: 110,
      cursor_y: 110,
    });
    const result = await driver.click(10, 10, {}, 'cap-1');
    expect(result).toEqual({
      focusBefore: 'Edit',
      focusAfter: 'Edit',
      // The HWNDs are the identity; two fields in one dialog share one class.
      focusBeforeHwnd: '262154',
      focusAfterHwnd: '262402',
      cursor: { x: 110, y: 110 },
      cursorOk: true,
    });
  });

  it('does not invent a focus answer the driver never gave', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    transport.on('click', { ok: true, focus_reason: 'target is not foreground' });
    // No focus fields, no cursor fields: nothing is invented for the model to read.
    expect(await driver.click(10, 10, {}, 'cap-1')).toEqual({
      focusBefore: '',
      focusAfter: '',
      focusReason: 'target is not foreground',
    });
  });

  it('flags a cursor that did not land where the click aimed', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    transport.on('click', {
      ok: true,
      focus_before: 'Edit',
      focus_after: 'Button',
      cursor_x: 400,
      cursor_y: 400,
    });
    const result = await driver.click(10, 10, {}, 'cap-1');
    expect(result.cursorOk).toBe(false);
    expect(result.cursor).toEqual({ x: 400, y: 400 });
  });
});

describe('PowerShellDesktopDriver B3 abort/release', () => {
  it('dispose() sends the release-all (dispose) op to the transport (B3)', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });

    await driver.dispose();

    expect(transport.disposed).toBe(true);
    // The release-all is the `dispose` op the real transport sends on teardown —
    // the driver must actually send it, not merely call transport.dispose().
    expect(transport.sent.some((o) => o['op'] === 'dispose')).toBe(true);
  });

  it('dispose() is idempotent', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.dispose();
    await driver.dispose(); // Should not throw.
    expect(transport.disposed).toBe(true);
  });

  it('after dispose, input calls throw', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.dispose();

    // After dispose, the capture map is cleared, so any coordinate action fails.
    await expect(driver.click(10, 10, {}, 'cap-1')).rejects.toThrow(/unknown capture_id/);
  });
});

describe('PowerShellDesktopDriver coordinate transform', () => {
  it('maps image_px correctly with a non-zero origin', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });

    // Image (0,0) → physical (100,100) (the origin).
    await driver.moveMouse(0, 0, 'cap-1', 'image_px');
    const moveOp = transport.sent.find((o) => o['op'] === 'move');
    expect(moveOp).toBeDefined();
    expect(moveOp!['x']).toBe(100);
    expect(moveOp!['y']).toBe(100);
  });

  it('maps norm_1000 correctly', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });

    // norm_1000 (500,500) → image (400,300) → physical (500,400).
    await driver.moveMouse(500, 500, 'cap-1', 'norm_1000');
    const moveOp = transport.sent.find((o) => o['op'] === 'move');
    expect(moveOp).toBeDefined();
    // image_x = (500/1000)*800 = 400; physical_x = 400*(800/800)+100 = 500
    // image_y = (500/1000)*600 = 300; physical_y = 300*(600/600)+100 = 400
    expect(moveOp!['x']).toBe(500);
    expect(moveOp!['y']).toBe(400);
  });

  it('maps a downscaled image correctly', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    // Override the capture to simulate a downscaled image.
    transport.on('capture', {
      ok: true,
      png_base64: Buffer.from('fake').toString('base64'),
      capture_width: 1600,
      capture_height: 1200,
      image_width: 800,
      image_height: 600,
      origin: { x: 200, y: 150 },
      dpi_scale: 1.5,
      hwnd: '0x1234',
      pid: 9999,
      title: 'Test Window',
      class: 'TestWindowClass',
      process_name: 'testapp',
      process_start_time: 1700000000000,
      rect: { x: 200, y: 150, width: 1600, height: 1200 },
    });
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });

    // Image (400,300) in a 800×600 image of a 1600×1200 capture at origin (200,150).
    // image_x = 400; physical_x = 400*(1600/800)+200 = 1000
    // image_y = 300; physical_y = 300*(1200/600)+150 = 750
    await driver.moveMouse(400, 300, 'cap-1', 'image_px');
    const moveOp = transport.sent.find((o) => o['op'] === 'move');
    expect(moveOp).toBeDefined();
    expect(moveOp!['x']).toBe(1000);
    expect(moveOp!['y']).toBe(750);
  });
});

describe('PowerShellDesktopDriver identity binding', () => {
  it('sends expected_hwnd, expected_pid, expected_start_time with input ops', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });

    await driver.click(10, 10, {}, 'cap-1');
    const clickOp = transport.sent.find((o) => o['op'] === 'click');
    expect(clickOp).toBeDefined();
    expect(clickOp!['expected_hwnd']).toBe('0x1234');
    expect(clickOp!['expected_pid']).toBe(9999);
    expect(clickOp!['expected_start_time']).toBe(1700000000000);
  });
});

describe('PowerShellDesktopDriver pid-reuse binding (approve-time)', () => {
  it('refuses to approve a window whose process start time is unreadable (-1)', async () => {
    const transport = new FakeTransport();
    transport.on('capture', {
      ok: true,
      png_base64: Buffer.from('fake').toString('base64'),
      capture_width: 800,
      capture_height: 600,
      image_width: 800,
      image_height: 600,
      origin: { x: 100, y: 100 },
      dpi_scale: 1.0,
      hwnd: '0x1234',
      pid: 9999,
      title: 'Elevated Window',
      class: 'TestWindowClass',
      process_name: 'testapp',
      process_start_time: -1,
      rect: { x: 100, y: 100, width: 800, height: 600 },
    });
    const driver = new PowerShellDesktopDriver(transport);
    await expect(
      driver.capture({ kind: 'window', title: 'Elevated Window' }, { allowNewApproval: true }),
    ).rejects.toThrow(/cannot verify the process start time/);
  });

  it('refuses to approve a window whose process start time is missing', async () => {
    const transport = new FakeTransport();
    transport.on('capture', {
      ok: true,
      png_base64: Buffer.from('fake').toString('base64'),
      capture_width: 800,
      capture_height: 600,
      image_width: 800,
      image_height: 600,
      origin: { x: 100, y: 100 },
      dpi_scale: 1.0,
      hwnd: '0x1234',
      pid: 9999,
      title: 'System Window',
      class: 'TestWindowClass',
      process_name: 'testapp',
      // process_start_time intentionally omitted (Get-Process returned nothing)
      rect: { x: 100, y: 100, width: 800, height: 600 },
    });
    const driver = new PowerShellDesktopDriver(transport);
    await expect(
      driver.capture({ kind: 'window', title: 'System Window' }, { allowNewApproval: true }),
    ).rejects.toThrow(/cannot verify the process start time/);
  });
});

describe('PowerShellDesktopDriver capture approval binding', () => {
  it('refuses to bind a NEW window from a capture without a user approval', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    // No focus/approval yet: a plain capture must not approve the window for input.
    await expect(driver.capture({ kind: 'window', title: 'Test Window' })).rejects.toThrow(
      /not the approved target window/,
    );
    await expect(driver.typeText('hi')).rejects.toThrow(/no approved target window/);
  });

  it('sends approved target identity with typeText and press payloads', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });

    await driver.typeText('r9 desktop test line 2026-12-19');
    await driver.press(['ctrl', 'a']);

    const typeOp = transport.sent.find((m) => m['op'] === 'type');
    expect(typeOp).toEqual({
      op: 'type',
      text: 'r9 desktop test line 2026-12-19',
      expected_hwnd: '0x1234',
      expected_pid: 9999,
      expected_start_time: 1700000000000,
    });

    const pressOp = transport.sent.find((m) => m['op'] === 'press');
    expect(pressOp).toEqual({
      op: 'press',
      keys: ['ctrl', 'a'],
      expected_hwnd: '0x1234',
      expected_pid: 9999,
      expected_start_time: 1700000000000,
    });
  });

  it('allows re-capturing the already-approved window without a new approval', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    expect(driver.coversTitle('test win')).toBe(true);
    expect(driver.coversTitle('Other')).toBe(false);
    const cap = await driver.capture({ kind: 'window', title: 'Test Window' });
    if (cap.kind !== 'window') throw new Error('expected window capture');
    expect(cap.approvedHwnd).toBe('0x1234');
  });

  it('refuses a covered title that resolves to a DIFFERENT hwnd', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    transport.on('capture', {
      ok: true,
      png_base64: '',
      capture_width: 10,
      capture_height: 10,
      image_width: 10,
      image_height: 10,
      origin: { x: 0, y: 0 },
      dpi_scale: 1,
      hwnd: '0x9999',
      pid: 1,
      title: 'Test Window (2)',
      class: 'X',
      process_name: 'other',
      process_start_time: 5,
      rect: { x: 0, y: 0, width: 10, height: 10 },
    });
    await expect(driver.capture({ kind: 'window', title: 'Test Window' })).rejects.toThrow(
      /not the approved target window/,
    );
  });

  it('refuses VS Code forks as a control target', async () => {
    for (const name of ['Code - Insiders', 'Cursor', 'Windsurf', 'VSCodium']) {
      const transport = new FakeTransport();
      const driver = makeDriver(transport);
      transport.on('capture', {
        ok: true,
        png_base64: '',
        capture_width: 10,
        capture_height: 10,
        image_width: 10,
        image_height: 10,
        origin: { x: 0, y: 0 },
        dpi_scale: 1,
        hwnd: '0x1',
        pid: 1,
        title: 'editor',
        class: 'Chrome_WidgetWin_1',
        process_name: name,
        process_start_time: 5,
        rect: { x: 0, y: 0, width: 10, height: 10 },
      });
      await expect(
        driver.capture({ kind: 'window', title: 'editor' }, { allowNewApproval: true }),
      ).rejects.toThrow(/VS Code window/);
    }
  });

  it('scroll forwards negative deltas unchanged (the PS driver negates WHEEL)', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    const cap = await driver.capture(
      { kind: 'window', title: 'Test Window' },
      { allowNewApproval: true },
    );
    await driver.scroll(10, 10, { x: -2, y: -3 }, cap.captureId);
    const op = transport.sent.find((o) => o['op'] === 'scroll');
    expect(op).toMatchObject({ delta_x: -2, delta_y: -3 });
  });
});

/**
 * Report §3.1: `Get-WindowInfo` emits geometry nested under `rect`, but the old
 * TS reader looked for top-level `x`/`y`/`width`/`height` and `num()` defaulted
 * every missing field to `0` — so `desktop_windows` listed every window as
 * `(0,0 0×0)`. These tests pin the nested mapping and the validation that turns
 * a malformed item into a named skip instead of a plausible zero.
 */
describe('PowerShellDesktopDriver list_windows rect mapping (report §3.1)', () => {
  function driverWithWindows(windows: unknown[]): PowerShellDesktopDriver {
    const transport = new FakeTransport();
    transport.on('list_windows', { ok: true, windows });
    return new PowerShellDesktopDriver(transport);
  }

  it('maps the nested rect, keeping a valid negative origin', async () => {
    const driver = driverWithWindows([
      { id: '0x1', title: 'Left monitor app', rect: { x: -1920, y: 0, width: 800, height: 600 } },
      { id: '0x2', title: 'Maximized app', rect: { x: -8, y: -8, width: 3856, height: 1616 } },
    ]);
    const listing = await driver.listWindows();
    expect(listing.windows).toEqual([
      { id: '0x1', title: 'Left monitor app', rect: { x: -1920, y: 0, width: 800, height: 600 } },
      { id: '0x2', title: 'Maximized app', rect: { x: -8, y: -8, width: 3856, height: 1616 } },
    ]);
    expect(listing.skipped).toEqual([]);
  });

  it('skips a malformed rect instead of reporting a 0×0 row, and says so', async () => {
    const driver = driverWithWindows([
      // The old shape the TS reader expected: no nested rect at all.
      { id: '0x1', title: 'Old-shape window', x: 10, y: 20, width: 300, height: 200 },
      // Zero/negative size is never real geometry.
      { id: '0x2', title: 'Zero size', rect: { x: 0, y: 0, width: 0, height: 0 } },
      { id: '0x3', title: 'Negative size', rect: { x: 0, y: 0, width: -5, height: 10 } },
      // Non-finite values from a corrupted protocol line.
      { id: '0x4', title: 'NaN size', rect: { x: 0, y: 0, width: NaN, height: 10 } },
      // Strings are not numbers — a JSON/encoding break must not pass.
      { id: '0x5', title: 'String rect', rect: { x: '0', y: '0', width: '10', height: '10' } },
      // Valid, so the skips above cannot be mistaken for "everything is dropped".
      { id: '0x6', title: 'Good window', rect: { x: 5, y: 6, width: 7, height: 8 } },
    ]);
    const listing = await driver.listWindows();
    expect(listing.windows).toEqual([
      { id: '0x6', title: 'Good window', rect: { x: 5, y: 6, width: 7, height: 8 } },
    ]);
    // Every skip is NAMED IN THE RESULT. A list that quietly lost a window is a
    // quieter version of the 0×0 row it replaces, and the model never sees the
    // log channel — so the reason has to travel with the data.
    expect(listing.skipped.length).toBe(5);
    for (const title of [
      'Old-shape window',
      'Zero size',
      'Negative size',
      'NaN size',
      'String rect',
    ]) {
      expect(listing.skipped.join('\n')).toContain(title);
    }
  });

  it('raises a named protocol error when the window list itself is missing', async () => {
    const transport = new FakeTransport();
    transport.on('list_windows', { ok: true, wins: [] }); // renamed field
    const driver = new PowerShellDesktopDriver(transport);
    await expect(driver.listWindows()).rejects.toThrow(/no window list \(protocol mismatch\)/);
  });

  it('binds focus_window to the nested rect, never a defaulted 0×0', async () => {
    const transport = new FakeTransport();
    transport.on('focus_window', {
      ok: true,
      window: {
        id: '0x1',
        title: 'Test Window',
        pid: 1,
        class: 'C',
        process_name: 'p',
        process_start_time: 1700000000000,
        rect: { x: 0, y: 0, width: 0, height: 0 },
      },
    });
    const driver = new PowerShellDesktopDriver(transport);
    // Pre-fix, this resolved successfully with rect {0,0,0,0}: `inRect` then
    // refused EVERY point (x >= 0 && x < 0 is never true), so the user saw a
    // misleading "point is outside the approved window's rect" for a window the
    // driver had never described. A bound-but-wrong rect is refused outright.
    await expect(driver.focusWindow({ kind: 'windowId', id: '0x1' })).rejects.toThrow(
      /malformed geometry.*cannot bind a target whose rect is unknown/s,
    );
  });

  it('refuses to bind a control target from a capture with malformed geometry', async () => {
    const transport = new FakeTransport();
    transport.on('capture', {
      ok: true,
      png_base64: Buffer.from('fake').toString('base64'),
      capture_width: 800,
      capture_height: 600,
      image_width: 800,
      image_height: 600,
      origin: { x: 100, y: 100 },
      dpi_scale: 1,
      hwnd: '0x1',
      pid: 1,
      title: 'Test Window',
      class: 'C',
      process_name: 'p',
      process_start_time: 1700000000000,
      rect: { x: 100, y: 100 }, // width/height missing
    });
    const driver = new PowerShellDesktopDriver(transport);
    await expect(
      driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true }),
    ).rejects.toThrow(/malformed geometry.*cannot bind a control target/s);
  });
});

describe('PowerShellDesktopDriver capture frame validation', () => {
  const baseCapture = {
    ok: true,
    png_base64: Buffer.from('fake').toString('base64'),
    capture_width: 1920,
    capture_height: 1080,
    image_width: 1920,
    image_height: 1080,
    origin: { x: 0, y: 0 },
    dpi_scale: 1,
  };

  it('reports capture size separately from the downscaled PNG size', async () => {
    const transport = new FakeTransport();
    transport.on('capture', {
      ...baseCapture,
      kind: 'monitor',
      capture_width: 3840,
      capture_height: 1600,
      image_width: 1344,
      image_height: 560,
      origin: { x: 0, y: 0 },
      monitor_index: 0,
      monitor_count: 1,
      monitor_device: '\\\\.\\DISPLAY9',
    });
    const driver = new PowerShellDesktopDriver(transport);
    const cap = await driver.capture({ kind: 'monitor', index: 0 });
    if (cap.kind !== 'monitor') throw new Error('expected monitor capture');
    expect(cap.width).toBe(1344);
    expect(cap.height).toBe(560);
    expect(cap.captureWidth).toBe(3840);
    expect(cap.captureHeight).toBe(1600);
    expect(cap.origin).toEqual({ x: 0, y: 0 });
    expect(cap.monitorIndex).toBe(0);
    expect(cap.monitorCount).toBe(1);
    expect(cap.monitorDevice).toBe('\\\\.\\DISPLAY9');
    // The request carries the index, so the driver cannot substitute another display.
    expect(transport.sent.find((o) => o['op'] === 'capture')).toMatchObject({ index: 0 });
  });

  it('refuses a monitor capture whose response omits the monitor metadata', async () => {
    // The old driver shape (no monitor_index/count/device) used to resolve with
    // the fields absent, so the tool rendered "monitor ? of ?" and reported a
    // successful capture of a display nobody could identify. A monitor capture
    // that cannot say WHICH display it took is now a protocol refusal.
    const transport = new FakeTransport();
    transport.on('capture', { ...baseCapture });
    const driver = new PowerShellDesktopDriver(transport);
    await expect(driver.capture({ kind: 'monitor', index: 0 })).rejects.toThrow(
      /unusable monitor metadata \(monitor_index missing or not a whole number\)/,
    );
  });

  it('refuses a monitor capture that names a different display than requested', async () => {
    const transport = new FakeTransport();
    transport.on('capture', {
      ...baseCapture,
      monitor_index: 1,
      monitor_count: 2,
      monitor_device: '\\\\.\\DISPLAY2',
    });
    const driver = new PowerShellDesktopDriver(transport);
    await expect(driver.capture({ kind: 'monitor', index: 0 })).rejects.toThrow(
      /monitor_index 1 is not the requested display 0/,
    );
  });

  it('refuses monitor metadata whose count does not contain the index', async () => {
    const transport = new FakeTransport();
    transport.on('capture', {
      ...baseCapture,
      monitor_index: 2,
      monitor_count: 2,
      monitor_device: '\\\\.\\DISPLAY3',
    });
    const driver = new PowerShellDesktopDriver(transport);
    await expect(driver.capture({ kind: 'monitor', index: 2 })).rejects.toThrow(
      /monitor_index 2 is outside the reported range of 2 display\(s\)/,
    );
  });

  it('refuses monitor metadata with an empty device name', async () => {
    const transport = new FakeTransport();
    transport.on('capture', {
      ...baseCapture,
      monitor_index: 0,
      monitor_count: 1,
      monitor_device: '',
    });
    const driver = new PowerShellDesktopDriver(transport);
    await expect(driver.capture({ kind: 'monitor', index: 0 })).rejects.toThrow(
      /monitor_device is empty/,
    );
  });

  it('refuses a fractional, negative, or non-finite monitor index before any request', async () => {
    // The schema declares integer/minimum 0, but schema validation is offline
    // only — a model can still send 0.5. PowerShell casts request values to
    // [int], so an unvalidated 0.5 would capture monitor 0 after the user
    // approved "a monitor", and -1 would wrap to an unintended display. The
    // refusal must happen BEFORE the transport sees anything.
    for (const bad of [0.5, -1, -0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const transport = new FakeTransport();
      transport.on('capture', {
        ...baseCapture,
        monitor_index: 0,
        monitor_count: 1,
        monitor_device: '\\\\.\\DISPLAY1',
      });
      const driver = new PowerShellDesktopDriver(transport);
      await expect(driver.capture({ kind: 'monitor', index: bad })).rejects.toThrow(
        /monitor must be a whole number 0 or greater/,
      );
      expect(transport.sent.filter((o) => o['op'] === 'capture')).toEqual([]);
    }
  });

  it('refuses a capture whose frame size or origin is missing', async () => {
    for (const broken of [
      { capture_width: undefined },
      { image_height: 0 },
      { origin: { x: 0 } },
      { origin: undefined },
    ]) {
      const transport = new FakeTransport();
      transport.on('capture', { ...baseCapture, ...broken });
      const driver = new PowerShellDesktopDriver(transport);
      await expect(driver.capture({ kind: 'monitor', index: 0 })).rejects.toThrow(
        /incomplete capture frame/,
      );
    }
  });

  it('refuses an empty PNG rather than reporting a successful capture', async () => {
    const transport = new FakeTransport();
    transport.on('capture', {
      ...baseCapture,
      png_base64: '',
      monitor_index: 0,
      monitor_count: 1,
      monitor_device: '\\\\.\\DISPLAY1',
    });
    const driver = new PowerShellDesktopDriver(transport);
    await expect(driver.capture({ kind: 'monitor', index: 0 })).rejects.toThrow(/empty image/);
  });
});

/**
 * AC2: the bundled driver script drops a DWM-cloaked window only when it also
 * has no real rect (hidden shell surfaces, suspended Store apps report 0x0), so
 * a 0x0 cloaked row never reaches the model as "malformed" — while cloaked
 * windows with a real rect (Settings on another virtual desktop, full-screen
 * overlays) stay listed as focusable targets. Pinned against the script text,
 * the same pattern desktopToolHandlers.test.ts uses for Find-Window.
 */
import driverScript from '../../src/tools/desktop/desktopDriver.ps1';

/**
 * The press case body, extracted up to the held-input ops that now follow it
 * (R3 added key_down right after press, so the old "up to default" regex
 * would swallow the new ops into the press block).
 */
function pressCaseBody(): string {
  const match = driverScript.match(
    /'press' \{([\s\S]*?)\r?\n {8}\}\r?\n(?: {8}#[^\n]*\r?\n)* {8}'key_down'/,
  );
  if (!match?.[1]) throw new Error('missing press op block in desktopDriver.ps1');
  return match[1];
}

/** A case inside the default branch (8-space closing brace). */
function innerCaseBody(name: string): string {
  const match = driverScript.match(new RegExp(`'${name}' \\{([\\s\\S]*?)\\r?\\n {8}\\}`));
  if (!match?.[1]) throw new Error(`missing op case '${name}'`);
  return match[1];
}

/** A case above the default branch's Test-Target gate (4-space closing brace). */
function topCaseBody(name: string): string {
  const match = driverScript.match(new RegExp(`'${name}' \\{([\\s\\S]*?)\\r?\\n {4}\\}`));
  if (!match?.[1]) throw new Error(`missing top-level op case '${name}'`);
  return match[1];
}

describe('desktopDriver.ps1 filters DWM-cloaked windows', () => {
  it('declares DwmGetWindowAttribute with DWMWA_CLOAKED in the Win32 block', () => {
    expect(driverScript).toMatch(
      /DllImport\("dwmapi\.dll"\)\] public static extern int DwmGetWindowAttribute/,
    );
    expect(driverScript).toContain('DWMWA_CLOAKED = 14');
  });

  it('IsCloaked keeps the window when the call fails (HRESULT != 0)', () => {
    expect(driverScript).toMatch(
      /DwmGetWindowAttribute\(h, DWMWA_CLOAKED, out cloaked, 4\) == 0 && cloaked != 0/,
    );
  });

  it('Get-AllWindows drops a cloaked window only when its rect is 0x0 or invalid', () => {
    const body = driverScript.match(/function Get-AllWindows \{([\s\S]*?)\r?\n\}/)?.[1];
    expect(body).toBeDefined();
    // The callback stays visibility-only: cloaked windows with a real rect are
    // focusable (SetForegroundWindow switches the virtual desktop) and capturable.
    expect(body).toMatch(/if \(\[Forge\.Win32\]::IsWindowVisible\(\$h\)\)/);
    expect(body).not.toMatch(/IsWindowVisible\(\$h\) -and -not/);
    // The narrow rule: cloaked AND width/height <= 0.
    expect(body).toMatch(/IsCloaked\(\$h\) -and \(\$r\.width -le 0 -or \$r\.height -le 0\)/);
  });
});

describe('desktopDriver.ps1 keyboard input sequencing', () => {
  it('declares KEYEVENTF_EXTENDEDKEY and MapVirtualKey in Win32', () => {
    expect(driverScript).toContain('KEYEVENTF_EXTENDEDKEY = 0x0001');
    expect(driverScript).toMatch(
      /DllImport\("user32\.dll"\)\] public static extern uint MapVirtualKey\(uint uCode, uint uMapType\)/,
    );
  });

  it('New-VkInput populates scan codes via MapVirtualKey and sets KEYEVENTF_EXTENDEDKEY', () => {
    const body = driverScript.match(/function New-VkInput\(\$vk, \$up\) \{([\s\S]*?)\r?\n\}/)?.[1];
    expect(body).toBeDefined();
    expect(body).toContain('MapVirtualKey([uint32]$vk, 0)');
    expect(body).toContain('KEYEVENTF_EXTENDEDKEY');
  });

  it('type handler sends one character down+up pair per Send-Inputs call with a settle delay', () => {
    const typeBlock = driverScript.match(/'type' \{([\s\S]*?)\r?\n {8}\}\r?\n {8}'press'/)?.[1];
    expect(typeBlock).toBeDefined();
    expect(typeBlock).toContain(
      'Send-Inputs @((New-UnicodeInput $text[$i] $false), (New-UnicodeInput $text[$i] $true))',
    );
    expect(typeBlock).toMatch(/Start-Sleep -Milliseconds \d+/);
    expect(typeBlock).not.toContain('Send-Inputs $batch');
  });

  it('press handler validates all keys first and steps downs and ups individually', () => {
    const pressBlock = pressCaseBody();
    const unknownCheck = pressBlock.indexOf('Get-UnknownKeyReason');
    const firstSend = pressBlock.indexOf('Send-Inputs');
    expect(unknownCheck).toBeGreaterThan(-1);
    expect(firstSend).toBeGreaterThan(unknownCheck);
    expect(pressBlock).toContain('Send-Inputs @((New-KeyInput $names[$i] $false))');
    expect(pressBlock).toContain('Send-Inputs @((New-KeyInput $names[$i] $true))');
    expect(pressBlock).toMatch(/Start-Sleep -Milliseconds \d+/);
  });

  it('press handler tracks sent key-downs and releases them in reverse order on failure', () => {
    const pressBlock = pressCaseBody();
    expect(pressBlock).toContain('$downVks = New-Object System.Collections.ArrayList');
    expect(pressBlock).toContain('[void]$downVks.Add($names[$i])');
    expect(pressBlock).toContain('[void]$downVks.RemoveAt($downVks.Count - 1)');
    expect(pressBlock).toContain('for ($j = $downVks.Count - 1; $j -ge 0; $j--)');
    expect(pressBlock).toContain('Send-Inputs @((New-KeyInput $downVks[$j] $true))');
    expect(pressBlock).toContain('also failed to release held keys');
  });

  it('the unknown-key refusal keeps the learned prefix and names the families (R9)', () => {
    expect(driverScript).toMatch(/unknown key '\$k' - supported: letters\/digits/);
    expect(driverScript).toMatch(/Send a chord as separate names, or \+-joined like/);
  });

  it('type handler reports when a character down was sent and its up failed', () => {
    const typeBlock = driverScript.match(/'type' \{([\s\S]*?)\r?\n {8}\}\r?\n {8}'press'/)?.[1];
    expect(typeBlock).toBeDefined();
    expect(typeBlock).toContain("if ($origErr -match 'sent 1 of 2')");
    expect(typeBlock).toContain('Send-Inputs @((New-UnicodeInput $text[$i] $true))');
    expect(typeBlock).toContain('character down was sent and its up failed');
    expect(typeBlock).toContain('release also failed');
  });
});

describe.skipIf(process.platform !== 'win32')(
  'desktopDriver.ps1 release-on-failure behavioural check',
  () => {
    it('releases held modifiers in reverse order on mid-chord failure and surfaces release errors', () => {
      const typeBlock = driverScript.match(/'type' \{([\s\S]*?)\r?\n {8}\}\r?\n {8}'press'/)?.[1];
      const pressBlock = pressCaseBody();
      expect(typeBlock).toBeDefined();

      const harness = `
$KEYS = @{ ctrl = @{ vk = 0x11 }; shift = @{ vk = 0x10 }; a = @{ vk = 0x41 } }
$script:log = New-Object System.Collections.ArrayList
$script:failAt = 0
$script:failMsg = ''
$script:alsoFailRelease = $false
$script:callCount = 0
function Test-Target($h, $p, $s, $t) { return @{ ok = $true } }
function Test-KeyboardFocus($h) { return @{ ok = $true; focusClass = 'Edit' } }
function Get-UnknownKeyReason($k) { return "unknown key '$k'" }
function New-KeyInput($name, $up) { return @{ kind = 'k'; name = "$name"; up = $up } }
function New-UnicodeInput($ch, $up) { return @{ kind = 'u'; ch = [string]$ch; up = $up } }
function Send-Inputs($inputList) {
  $script:callCount++
  if ($script:failAt -gt 0 -and $script:callCount -eq $script:failAt) {
    throw $script:failMsg
  }
  if ($script:alsoFailRelease -and $inputList[0].up -eq $true) {
    throw "release blocked"
  }
  foreach ($inp in $inputList) {
    [void]$script:log.Add("$($inp.kind):$($inp.name)$($inp.vk)$($inp.ch):$($inp.up)")
  }
}
function Invoke-TestOp($req) {
  $exp = @{ hwnd = 1; pid = 1; start_time = '0' }
  $fg = @{}
  switch ($req.op) {
    'type' {
${typeBlock}
    }
    'press' {
${pressBlock}
    }
    default { return @{ ok = $false; reason = 'unknown' } }
  }
}

function Run-Case($name, $req, $failAt, $failMsg, $alsoFailRelease) {
  $script:log.Clear()
  $script:callCount = 0
  $script:failAt = $failAt
  $script:failMsg = $failMsg
  $script:alsoFailRelease = $alsoFailRelease
  $err = $null
  try {
    $null = Invoke-TestOp $req
  } catch {
    $err = $_.Exception.Message
  }
  return @{ name = $name; err = $err; log = @($script:log) }
}

$results = @(
  (Run-Case 'press_mid_down_fail' @{ op = 'press'; keys = @('ctrl', 'shift', 'a') } 3 'SendInput blocked (sent 0 of 1)' $false),
  (Run-Case 'press_release_fail' @{ op = 'press'; keys = @('ctrl', 'a') } 2 'SendInput blocked (sent 0 of 1)' $true),
  (Run-Case 'type_partial_pair' @{ op = 'type'; text = 'x' } 1 'SendInput blocked (sent 1 of 2)' $false),
  (Run-Case 'type_partial_pair_rel_fail' @{ op = 'type'; text = 'x' } 1 'SendInput blocked (sent 1 of 2)' $true)
)
$results | ConvertTo-Json -Compress -Depth 5
`;

      const encoded = Buffer.from(harness, 'utf16le').toString('base64');
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        { encoding: 'utf8', timeout: 15_000 },
      );
      const cases = JSON.parse(out.trim()) as Array<{
        name: string;
        err: string | null;
        log: string[];
      }>;
      const byName = Object.fromEntries(cases.map((c) => [c.name, c]));

      expect(byName['press_mid_down_fail']?.err).toBe('SendInput blocked (sent 0 of 1)');
      expect(byName['press_mid_down_fail']?.log).toEqual([
        'k:ctrl:False',
        'k:shift:False',
        'k:shift:True',
        'k:ctrl:True',
      ]);

      expect(byName['press_release_fail']?.err).toContain('SendInput blocked (sent 0 of 1)');
      expect(byName['press_release_fail']?.err).toContain('also failed to release held keys');
      expect(byName['press_release_fail']?.err).toContain('release blocked');

      expect(byName['type_partial_pair']?.err).toContain('SendInput blocked (sent 1 of 2)');
      expect(byName['type_partial_pair']?.err).toContain(
        'character down was sent and its up failed',
      );
      expect(byName['type_partial_pair']?.log).toEqual(['u:x:True']);

      expect(byName['type_partial_pair_rel_fail']?.err).toContain(
        'SendInput blocked (sent 1 of 2)',
      );
      expect(byName['type_partial_pair_rel_fail']?.err).toContain(
        'release also failed: release blocked',
      );
    });
  },
);

describe.skipIf(process.platform !== 'win32')(
  'desktopDriver.ps1 held-input ops (Neon fixes 1, 4)',
  () => {
    it('key_down and key_up really execute: the table is read, nothing strands', () => {
      const resolveKey = driverScript.match(
        /function Resolve-Key\(\[string\]\$name\) \{[\s\S]*?\r?\n\}/,
      )?.[0];
      expect(resolveKey).toBeDefined();
      const harness = `
$ErrorActionPreference = 'Stop'
$KEYS = @{ ctrl = @{ vk = 0x11 }; shift = @{ vk = 0x10 }; a = @{ vk = 0x41 }; b = @{ vk = 0x42 } }
$MODIFIER_VKS = @(0x10, 0x11, 0x12, 0x5B, 0x5C, 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5)
$script:heldKeys = New-Object System.Collections.ArrayList
$script:log = New-Object System.Collections.ArrayList
$script:failAt = 0
$script:callCount = 0
function Test-KeyboardFocus($h) { return @{ ok = $true; focusClass = 'Edit' } }
function Get-ForegroundInfo { return @{ hwnd = '1'; pid = 1; title = 't' } }
function Get-UnknownKeyReason($k) { return "unknown key '$k'" }
function New-KeyInput($name, $up) { return @{ kind = 'k'; name = "$name"; up = $up } }
function Send-Inputs($inputList) {
  $script:callCount++
  if ($script:failAt -gt 0 -and $script:callCount -eq $script:failAt) { throw 'SendInput blocked (sent 0 of 1)' }
  foreach ($inp in $inputList) { [void]$script:log.Add("$($inp.kind):$($inp.name):$($inp.up)") }
}
${resolveKey}
function Invoke-TestOp($req) {
  $exp = @{ hwnd = 1; pid = 1; start_time = '0' }
  $fg = @{ hwnd = '1'; pid = 1; title = 't' }
  switch ($req.op) {
    'key_down' {
${innerCaseBody('key_down')}
    }
    'key_up' {
${topCaseBody('key_up')}
    }
    default { return @{ ok = $false; reason = 'unknown' } }
  }
}
function Run-Case($name, $req, $failAt) {
  $script:log.Clear()
  $script:callCount = 0
  $script:failAt = $failAt
  $script:heldKeys.Clear()
  $err = $null
  $res = $null
  try { $res = Invoke-TestOp $req } catch { $err = $_.Exception.Message }
  $ok = $false
  $reason = ''
  if ($res -and $res.ContainsKey('ok')) { $ok = $res.ok }
  if ($res -and $res.ContainsKey('reason')) { $reason = "$($res.reason)" }
  return @{ name = $name; err = $err; ok = $ok; reason = $reason; log = @($script:log); held = @($script:heldKeys | ForEach-Object { if ($_.Contains('vk')) { [int]$_.vk } else { -1 } }) }
}
$results = @(
  (Run-Case 'key_down_chord' @{ op = 'key_down'; keys = @('ctrl', 'a') } 0),
  (Run-Case 'key_up_chord' @{ op = 'key_up'; keys = @('ctrl', 'a') } 0),
  (Run-Case 'key_down_unknown' @{ op = 'key_down'; keys = @('ctrl', 'bogus') } 0),
  (Run-Case 'key_down_mid_fail' @{ op = 'key_down'; keys = @('a', 'b') } 2)
)
# One key released must leave the other tracked (the ps1 side of Neon fix 3).
$script:log.Clear()
$script:callCount = 0
$script:failAt = 0
$script:heldKeys.Clear()
$null = Invoke-TestOp @{ op = 'key_down'; keys = @('a') }
$null = Invoke-TestOp @{ op = 'key_down'; keys = @('b') }
$null = Invoke-TestOp @{ op = 'key_up'; keys = @('a') }
$results += @{ name = 'sequence'; err = $null; ok = $true; reason = ''; log = @($script:log); held = @($script:heldKeys | ForEach-Object { if ($_.Contains('vk')) { [int]$_.vk } else { -1 } }) }
$results | ConvertTo-Json -Compress -Depth 5
`;
      const encoded = Buffer.from(harness, 'utf16le').toString('base64');
      const cases = JSON.parse(
        execFileSync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
          { encoding: 'utf8', timeout: 30_000 },
        ).trim(),
      ) as Array<{
        name: string;
        err: string | null;
        ok: boolean;
        reason: string;
        log: string[];
        held: number[];
      }>;
      const byName = Object.fromEntries(cases.map((c) => [c.name, c]));

      // Neon fix 1: key_down/key_up resolve through $script:KEYS — before the
      // fix the `$keys` local shadowed the table and every call crashed.
      expect(byName['key_down_chord']?.err).toBeNull();
      expect(byName['key_down_chord']?.ok).toBe(true);
      expect(byName['key_down_chord']?.log).toEqual(['k:ctrl:False', 'k:a:False']);
      // R4: the modifier is not tracked; the letter is.
      expect(byName['key_down_chord']?.held).toEqual([65]);
      expect(byName['key_up_chord']?.err).toBeNull();
      expect(byName['key_up_chord']?.log).toEqual(['k:ctrl:True', 'k:a:True']);
      // Neon fix 4: every name validates before any send — nothing was sent.
      expect(byName['key_down_unknown']?.ok).toBe(false);
      expect(byName['key_down_unknown']?.reason).toMatch(/^unknown key 'bogus'/);
      expect(byName['key_down_unknown']?.log).toEqual([]);
      expect(byName['key_down_unknown']?.held).toEqual([]);
      // Neon fix 4: the second down failed; the first was released in reverse.
      expect(byName['key_down_mid_fail']?.err).toBe('SendInput blocked (sent 0 of 1)');
      expect(byName['key_down_mid_fail']?.log).toEqual(['k:a:False', 'k:a:True']);
      expect(byName['key_down_mid_fail']?.held).toEqual([]);
      // One key released leaves the other tracked.
      expect(byName['sequence']?.log).toEqual(['k:a:False', 'k:b:False', 'k:a:True']);
      expect(byName['sequence']?.held).toEqual([66]);
    });
  },
);

describe.skipIf(process.platform !== 'win32')(
  'desktopDriver.ps1 at-cursor ops (Neon fix 2)',
  () => {
    it('click and scroll at_cursor run on a ConvertFrom-Json request without x/y', () => {
      const addType = driverScript.match(/Add-Type -TypeDefinition @'\r?\n[\s\S]*?\r?\n'@/)?.[0];
      const clickBlock = driverScript.match(/'click' \{([\s\S]*?)\r?\n {8}\}/)?.[1];
      const scrollBlock = driverScript.match(/'scroll' \{([\s\S]*?)\r?\n {8}\}/)?.[1];
      expect(addType).toBeDefined();
      expect(clickBlock).toBeDefined();
      expect(scrollBlock).toBeDefined();
      const harness = `
$ErrorActionPreference = 'Stop'
${addType}
$script:log = New-Object System.Collections.ArrayList
function Test-Target($h, $p, $s, $t) {
  if ($null -eq $t) { return @{ ok = $true } }
  [void]$script:log.Add("gate:$($t.x):$($t.y)")
  return @{ ok = $true }
}
function Test-KeyboardFocus($h) { return @{ ok = $true; focusClass = 'Edit' } }
function Send-AbsoluteMove($x, $y) { [void]$script:log.Add("move:$([int][double]$x):$([int][double]$y)") }
function Send-Button($down, $button) { [void]$script:log.Add("btn:$($button):$down") }
function Send-ModifierChord($mods, $up) { $n = @($mods).Count; if ($n -eq 0) { return }; [void]$script:log.Add("mods:$($n):$($up)") }
function Resolve-Key($n) { return @{} }
function New-MouseInput($x, $y, $flags, $data) { return @{ kind = 'm'; flags = [int]$flags; data = [int]$data } }
function Send-Inputs($inputList) {
  foreach ($inp in $inputList) {
    if ($inp.kind -eq 'm') { [void]$script:log.Add("wheel:$($inp.flags):$($inp.data)") }
    else { [void]$script:log.Add('other') }
  }
}
function Start-Sleep([int]$Milliseconds = 0) { }
$MOUSEEVENTF_HWHEEL = 0x1000
function Invoke-TestOp($req) {
  $exp = @{ hwnd = 1; pid = 1; start_time = '0' }
  $fg = @{ hwnd = '1'; pid = 1; title = 't' }
  switch ($req.op) {
    'click' {
${clickBlock}
    }
    'scroll' {
${scrollBlock}
    }
    default { return @{ ok = $false; reason = 'unknown' } }
  }
}
function Run-Op($json) {
  $script:log.Clear()
  $req = $json | ConvertFrom-Json
  $err = $null
  $res = $null
  try { $res = Invoke-TestOp $req } catch { $err = $_.Exception.Message }
  $out = @{ err = $err; log = @($script:log) }
  if ($res) { $out.ok = $res.ok }
  if ($res -and $res.Contains('aim_x')) { $out.aim_x = $res.aim_x; $out.aim_y = $res.aim_y }
  return $out
}
$clickRes = Run-Op '{"op":"click","at_cursor":true,"button":"left","clicks":1}'
$scrollRes = Run-Op '{"op":"scroll","at_cursor":true,"delta_x":0,"delta_y":-3}'
@{ click = $clickRes; scroll = $scrollRes } | ConvertTo-Json -Compress -Depth 6
`;
      // The harness embeds the whole Add-Type block — too long for
      // -EncodedCommand's command line; run it from a temp file instead.
      const scriptPath = join(tmpdir(), `desk-atcursor-${process.pid}-${Date.now()}.ps1`);
      writeFileSync(scriptPath, `\uFEFF${harness}`, 'utf8');
      let out: string;
      try {
        out = execFileSync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-File', scriptPath],
          { encoding: 'utf8', timeout: 30_000 },
        );
      } finally {
        rmSync(scriptPath, { force: true });
      }
      const res = JSON.parse(out.trim()) as {
        click: { err: string | null; ok?: boolean; aim_x?: number; aim_y?: number; log: string[] };
        scroll: { err: string | null; ok?: boolean; log: string[] };
      };
      // Neon fix 2: assigning $req.x on the PSCustomObject used to throw.
      expect(res.click.err).toBeNull();
      expect(res.click.ok).toBe(true);
      const gate = res.click.log.find((l) => l.startsWith('gate:'));
      expect(gate).toBeDefined();
      // The gate and the move both used the real cursor point, and the aim
      // echoes it; no modifier chord was sent (none given).
      expect(res.click.log).toContain(`move:${gate!.slice(5)}`);
      expect(res.click.aim_x).toBe(Number(gate!.slice(5).split(':')[0]));
      expect(res.click.log[res.click.log.length - 1]).toBe('btn:left:False');
      // No modifiers were given, so no modifier chord may be logged at all:
      // the empty-array normalization must not produce a blank-name send.
      expect(res.click.log.some((l) => l.startsWith('mods:'))).toBe(false);
      expect(res.scroll.err).toBeNull();
      expect(res.scroll.ok).toBe(true);
      const gateS = res.scroll.log.find((l) => l.startsWith('gate:'));
      expect(gateS).toBeDefined();
      expect(res.scroll.log).toContain(`move:${gateS!.slice(5)}`);
      // delta_y -3 scrolls down: WHEEL positive = away, so the driver negates.
      expect(res.scroll.log).toContain('wheel:2048:360');
      expect(res.scroll.log.some((l) => l.startsWith('mods:'))).toBe(false);
    });
  },
);

describe('PowerShellDesktopDriver held-input ops (R3/R4)', () => {
  it('keyDown/keyUp send the normalized chord with side modifiers kept', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    await driver.keyDown(['rctrl', 'ctrl+`']);
    expect(transport.sent[transport.sent.length - 1]).toMatchObject({
      op: 'key_down',
      keys: ['rctrl', 'ctrl', '`'],
    });
    await driver.keyUp(['rctrl', 'ctrl+`']);
    expect(transport.sent[transport.sent.length - 1]).toMatchObject({
      op: 'key_up',
      keys: ['rctrl', 'ctrl', '`'],
    });
  });

  it('holdKey keeps the keys down for the full wait, then releases (R3)', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    // The setup capture is op 0; the hold assertions cover only what follows.
    const holdStart = transport.sent.length;
    vi.useFakeTimers();
    try {
      const hold = driver.holdKey(['a'], 5_000);
      await vi.advanceTimersByTimeAsync(2_500);
      // Mid-hold: the key is still down and nothing has released it.
      expect(transport.sent.slice(holdStart).map((o) => o['op'])).toEqual(['key_down']);
      await vi.advanceTimersByTimeAsync(2_500);
      await hold;
      expect(transport.sent.slice(holdStart).map((o) => o['op'])).toEqual(['key_down', 'key_up']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('holdKey releases at once when the wait is aborted (R3)', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    const holdStart = transport.sent.length;
    const ac = new AbortController();
    const hold = driver.holdKey(['a'], 60_000, ac.signal);
    // One macrotask flush: the key_down op is on the wire before the abort.
    await new Promise((resolve) => setImmediate(resolve));
    expect(transport.sent.slice(holdStart).map((o) => o['op'])).toEqual(['key_down']);
    ac.abort();
    await expect(hold).rejects.toThrow('desktop hold-key wait was aborted');
    expect(transport.sent.slice(holdStart).map((o) => o['op'])).toEqual(['key_down', 'key_up']);
  });

  it('an already-aborted signal still sends the key_up (cancel releases at once)', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    const holdStart = transport.sent.length;
    const ac = new AbortController();
    ac.abort();
    await expect(driver.holdKey(['a'], 5_000, ac.signal)).rejects.toThrow(
      'desktop hold-key wait was aborted',
    );
    expect(transport.sent.slice(holdStart).map((o) => o['op'])).toEqual(['key_down', 'key_up']);
  });

  it('releaseAll is a zero-spawn no-op when nothing is held (Neon note 3)', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    await driver.releaseAll();
    expect(transport.sent.filter((o) => o['op'] === 'release_all')).toHaveLength(0);
    await driver.keyDown(['a']);
    await driver.releaseAll();
    expect(transport.sent.filter((o) => o['op'] === 'release_all')).toHaveLength(1);
    // Nothing held anymore: the second call must not spawn PowerShell either.
    await driver.releaseAll();
    expect(transport.sent.filter((o) => o['op'] === 'release_all')).toHaveLength(1);
  });

  it('mouseDown holds the button; mouseUp and releaseAll clear it', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    await driver.mouseDown();
    expect(transport.sent[transport.sent.length - 1]).toMatchObject({
      op: 'mouse_down',
      button: 'left',
    });
    await driver.releaseAll();
    expect(transport.sent.filter((o) => o['op'] === 'release_all')).toHaveLength(1);
    await driver.mouseUp();
    expect(transport.sent[transport.sent.length - 1]).toMatchObject({
      op: 'mouse_up',
      button: 'left',
    });
    await driver.releaseAll(); // mouseUp released the button: no second spawn
    expect(transport.sent.filter((o) => o['op'] === 'release_all')).toHaveLength(1);
  });

  it('releaseAll still spawns while another key is held (Neon fix 3)', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    await driver.keyDown(['a']);
    await driver.keyDown(['b']);
    await driver.keyUp(['a']);
    await driver.releaseAll();
    expect(transport.sent.filter((o) => o['op'] === 'release_all')).toHaveLength(1);
    await driver.releaseAll();
    expect(transport.sent.filter((o) => o['op'] === 'release_all')).toHaveLength(1);
  });

  it('releaseAll still spawns while a key is held after mouseUp (Neon fix 3)', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    await driver.mouseDown();
    await driver.keyDown(['a']);
    await driver.mouseUp();
    await driver.releaseAll();
    expect(transport.sent.filter((o) => o['op'] === 'release_all')).toHaveLength(1);
    await driver.releaseAll();
    expect(transport.sent.filter((o) => o['op'] === 'release_all')).toHaveLength(1);
  });

  it('releaseAll still spawns while the button is held after a keyUp (Neon fix 3)', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    await driver.keyDown(['a']);
    await driver.mouseDown();
    await driver.keyUp(['a']);
    await driver.releaseAll();
    expect(transport.sent.filter((o) => o['op'] === 'release_all')).toHaveLength(1);
    await driver.releaseAll();
    expect(transport.sent.filter((o) => o['op'] === 'release_all')).toHaveLength(1);
  });

  it('holdKey reports the abort even when the release fails (Neon fix 5)', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    transport.failOp = 'key_up';
    const holdStart = transport.sent.length;
    const ac = new AbortController();
    const hold = driver.holdKey(['a'], 60_000, ac.signal);
    // One macrotask flush: the key_down op is on the wire before the abort.
    await new Promise((resolve) => setImmediate(resolve));
    ac.abort();
    // The abort error wins even though the key_up itself failed.
    await expect(hold).rejects.toThrow('desktop hold-key wait was aborted');
    expect(transport.sent.slice(holdStart).map((o) => o['op'])).toEqual(['key_down', 'key_up']);
  });

  it('a failed release outside an abort still surfaces (holdKey)', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    transport.failOp = 'key_up';
    vi.useFakeTimers();
    try {
      const hold = driver.holdKey(['a'], 5_000);
      // Attach the rejection handler before the timers fire: the release
      // throws while advanceTimersByTimeAsync drains microtasks, and a
      // rejection with no handler yet surfaces as an unhandled rejection.
      const settled = expect(hold).rejects.toThrow('release blocked: UIPI');
      await vi.advanceTimersByTimeAsync(5_000);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('PowerShellDesktopDriver at-cursor and read-only ops (R7)', () => {
  it('clickAtCursor sends at_cursor with clicks and modifiers', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    transport.on('click', {
      ok: true,
      focus_before: 'Edit',
      focus_after: 'Edit',
      aim_x: 500,
      aim_y: 400,
      cursor_x: 501,
      cursor_y: 400,
    });
    const result = await driver.clickAtCursor({ clicks: 2, modifiers: ['ctrl'] });
    expect(transport.sent.find((o) => o['op'] === 'click')).toMatchObject({
      at_cursor: true,
      clicks: 2,
      button: 'left',
      modifiers: ['ctrl'],
    });
    // 501 vs an aim of 500 is inside the ±2 px rounding window.
    expect(result.cursorOk).toBe(true);
  });

  it('clickAtCursor refuses clicks outside 1-3 before sending', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    await expect(driver.clickAtCursor({ clicks: 4 })).rejects.toThrow(/clicks must be 1, 2 or 3/);
    expect(transport.sent.filter((o) => o['op'] === 'click')).toHaveLength(0);
  });

  it('scrollAtCursor sends at_cursor with the delta', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    await driver.scrollAtCursor({ x: 0, y: -3 }, { modifiers: ['shift'] });
    expect(transport.sent.find((o) => o['op'] === 'scroll')).toMatchObject({
      at_cursor: true,
      delta_x: 0,
      delta_y: -3,
      modifiers: ['shift'],
    });
  });

  it('cursorPosition refuses without a capture, then maps physical pixels back', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await expect(driver.cursorPosition()).rejects.toThrow(/no capture exists/);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    transport.on('cursor_position', { ok: true, x: 200, y: 300 });
    // Capture origin (100,100) at 1:1 scale: physical (200,300) is image (100,200).
    expect(await driver.cursorPosition()).toEqual({ x: 100, y: 200 });
  });

  it('cursorPosition defaults to the newest capture and refuses a stale id', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    transport.on('cursor_position', { ok: true, x: 150, y: 150 });
    expect(await driver.cursorPosition()).toEqual({ x: 50, y: 50 });
    await expect(driver.cursorPosition('cap-999')).rejects.toThrow(/unknown capture_id/);
  });

  it('zoom converts the region to physical pixels before cropping', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    transport.on('zoom', {
      ok: true,
      png_base64: Buffer.from('fake').toString('base64'),
      capture_width: 20,
      capture_height: 20,
      image_width: 20,
      image_height: 20,
      origin: { x: 110, y: 120 },
      dpi_scale: 1.0,
    });
    const result = await driver.zoom([10, 20, 30, 40], 'cap-1');
    expect(transport.sent.find((o) => o['op'] === 'zoom')).toMatchObject({
      x0: 110,
      y0: 120,
      x1: 130,
      y1: 140,
    });
    expect(result.width).toBe(20);
    expect(result.png.length).toBeGreaterThan(0);
  });

  it('zoom refuses an inverted region or non-finite values before sending', async () => {
    const transport = new FakeTransport();
    const driver = makeDriver(transport);
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    await expect(driver.zoom([30, 20, 10, 40], 'cap-1')).rejects.toThrow(/x1 > x0/);
    await expect(driver.zoom([10, 20, Number.NaN, 40], 'cap-1')).rejects.toThrow(/finite numbers/);
    expect(transport.sent.filter((o) => o['op'] === 'zoom')).toHaveLength(0);
  });

  it('cursorPosition and zoom reconcile the live policy before reading captures (Neon fix 8)', async () => {
    const transport = new FakeTransport();
    transport.on('capture', {
      ok: true,
      png_base64: Buffer.from('fake').toString('base64'),
      capture_width: 800,
      capture_height: 600,
      image_width: 800,
      image_height: 600,
      origin: { x: 100, y: 100 },
      dpi_scale: 1.0,
      hwnd: '0x1234',
      pid: 9999,
      title: 'Test Window',
      class: 'TestWindowClass',
      process_name: 'code',
      process_start_time: 1700000000000,
      rect: { x: 100, y: 100, width: 800, height: 600 },
    });
    transport.on('foreground', { ok: true, hwnd: '0x1234', pid: 9999, title: 'Test Window' });
    transport.on('cursor_position', { ok: true, x: 200, y: 300 });
    let allowVsCode = true;
    const driver = new PowerShellDesktopDriver(transport);
    driver.setPolicySource(() => ({ allowVsCode }));
    await driver.capture({ kind: 'window', title: 'Test Window' }, { allowNewApproval: true });
    // Revoking the opt-in drops the Code capture; both reads must refuse
    // instead of using the stale record (Neon fix 8).
    allowVsCode = false;
    await expect(driver.cursorPosition()).rejects.toThrow(/unknown capture_id/);
    await expect(driver.zoom([10, 20, 30, 40], 'cap-1')).rejects.toThrow(/unknown capture_id/);
    expect(transport.sent.filter((o) => o['op'] === 'cursor_position')).toHaveLength(0);
    expect(transport.sent.filter((o) => o['op'] === 'zoom')).toHaveLength(0);
  });
});

describe.skipIf(process.platform !== 'win32')(
  'desktopDriver.ps1 key table (R5, acceptance 1)',
  () => {
    it('maps every acceptance key to the right VK, scan code and flags', () => {
      const addType = driverScript.match(/Add-Type -TypeDefinition @'\r?\n[\s\S]*?\r?\n'@/)?.[0];
      const keyTable = driverScript.match(/\$KEYS = @\{[\s\S]*?(?=\$MODIFIER_VKS)/)?.[0];
      const extendedVks = driverScript.match(/\$EXTENDED_VKS = @\([^\n]*\)/)?.[0];
      expect(addType).toBeDefined();
      expect(keyTable).toBeDefined();
      expect(extendedVks).toBeDefined();
      const functionNames = [
        'Get-UnknownKeyReason',
        'Resolve-Key',
        'New-ScanInput',
        'New-DescriptorInput',
        'New-KeyInput',
      ];
      const functions = functionNames
        .map(
          (name) =>
            driverScript.match(
              new RegExp(`function ${name}(\\([^)]*\\))? \\{[\\s\\S]*?\\r?\\n\\}`),
            )?.[0],
        )
        .filter((body) => body !== undefined);
      expect(functions.length).toBe(functionNames.length);
      const harness = `
${addType}
${keyTable}
${extendedVks}
${functions.join('\n')}
$cases = @(
  @('ctrl', $false, 'ctrl_down'), @('ctrl', $true, 'ctrl_up'),
  @('\`', $false, 'grave_down'), @('grave', $true, 'grave_up'),
  @('backquote', $false, 'backquote_down'),
  @('Return', $false, 'return_down'), @('enter', $false, 'enter_down'),
  @('numenter', $false, 'numenter_down'), @('KP_Add', $false, 'kpadd_down'),
  @('super', $false, 'super_down'), @('d', $false, 'd_down'),
  @('rshift', $false, 'rshift_down'), @('ralt', $false, 'ralt_down'),
  @('-', $false, 'minus_down'), @('=', $false, 'equal_down'),
  @('numdivide', $false, 'numdivide_down')
)
$rows = @()
foreach ($c in $cases) {
  $inp = New-KeyInput $c[0] $c[1]
  $rows += @{ label = $c[2]; vk = [int]$inp.u.ki.wVk; scan = [int]$inp.u.ki.wScan; flags = [int]$inp.u.ki.dwFlags }
}
try { $null = Resolve-Key 'bogus'; $rows += @{ label = 'bogus'; vk = -1; scan = -1; flags = -1; err = '' } }
catch { $rows += @{ label = 'bogus'; vk = -1; scan = -1; flags = -1; err = $_.Exception.Message } }
$rows | ConvertTo-Json -Compress -Depth 5
`;
      // The harness embeds the whole Add-Type block and key table — too long for
      // -EncodedCommand's command line; run it from a temp file instead.
      const scriptPath = join(tmpdir(), `desk-keytable-${process.pid}-${Date.now()}.ps1`);
      writeFileSync(scriptPath, `\uFEFF${harness}`, 'utf8');
      let out: string;
      try {
        out = execFileSync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-File', scriptPath],
          { encoding: 'utf8', timeout: 30_000 },
        );
      } finally {
        rmSync(scriptPath, { force: true });
      }
      const rows = JSON.parse(out.trim()) as Array<{
        label: string;
        vk: number;
        scan: number;
        flags: number;
        err?: string;
      }>;
      const byLabel = Object.fromEntries(rows.map((r) => [r.label, r]));
      // Modifier: VK-driven, never extended, keyup flag on release.
      expect(byLabel['ctrl_down']!.vk).toBe(0x11);
      expect(byLabel['ctrl_down']!.flags).toBe(0);
      expect(byLabel['ctrl_up']!.flags).toBe(0x0002);
      // Punctuation is scan-only (wVk=0): the physical key lands on ANY layout.
      expect(byLabel['grave_down']!.vk).toBe(0);
      expect(byLabel['grave_down']!.scan).toBe(0x29);
      expect(byLabel['grave_down']!.flags).toBe(0x0008); // KEYEVENTF_SCANCODE
      expect(byLabel['grave_up']!.flags).toBe(0x0008 | 0x0002);
      // backquote (Neon fix 6) resolves to the same scan-only grave key.
      expect(byLabel['backquote_down']!.vk).toBe(0);
      expect(byLabel['backquote_down']!.scan).toBe(0x29);
      expect(byLabel['minus_down']!.scan).toBe(0x0c);
      expect(byLabel['equal_down']!.scan).toBe(0x0d);
      // 'Return' resolves case-insensitively to VK 0x0D, not extended.
      expect(byLabel['return_down']!.vk).toBe(0x0d);
      expect(byLabel['return_down']!.flags).toBe(0);
      // numenter is VK 0x0D + scan 0x1C + EXTENDED — distinct from enter (R5).
      expect(byLabel['numenter_down']!.vk).toBe(0x0d);
      expect(byLabel['numenter_down']!.scan).toBe(0x1c);
      expect(byLabel['numenter_down']!.flags).toBe(0x0001);
      expect(byLabel['enter_down']!.flags).toBe(0);
      // KP_Add is VK 0x6B, not extended; numdivide (0x6F) IS extended.
      expect(byLabel['kpadd_down']!.vk).toBe(0x6b);
      expect(byLabel['kpadd_down']!.flags).toBe(0);
      expect(byLabel['numdivide_down']!.vk).toBe(0x6f);
      expect(byLabel['numdivide_down']!.flags).toBe(0x0001);
      // super is VK 0x5B + extended; the letter d is VK 0x44.
      expect(byLabel['super_down']!.vk).toBe(0x5b);
      expect(byLabel['super_down']!.flags).toBe(0x0001);
      expect(byLabel['d_down']!.vk).toBe(0x44);
      // R5: RShift (0xA1) stays NON-extended; RAlt/AltGr (0xA5) IS extended.
      expect(byLabel['rshift_down']!.vk).toBe(0xa1);
      expect(byLabel['rshift_down']!.flags).toBe(0);
      expect(byLabel['ralt_down']!.vk).toBe(0xa5);
      expect(byLabel['ralt_down']!.flags).toBe(0x0001);
      // R9: the refusal keeps the learned prefix.
      expect(byLabel['bogus']!.err).toMatch(/^unknown key 'bogus' - supported:/);
    });
  },
);

describe.skipIf(process.platform !== 'win32')('desktopDriver.ps1 drag (R8)', () => {
  it('steps with the hover pause, an 8-step floor and a 120-step cap', () => {
    const invokeDrag = driverScript.match(/function Invoke-Drag\([^)]*\) \{[\s\S]*?\r?\n\}/)?.[0];
    expect(invokeDrag).toBeDefined();
    const harness = `
$script:log = New-Object System.Collections.ArrayList
function Resolve-Key($n) { return @{} }
function Send-AbsoluteMove($x, $y) { [void]$script:log.Add("move:$([int][double]$x):$([int][double]$y)") }
function Send-Button($down, $button) { [void]$script:log.Add("btn:$($button):$down") }
function Send-ModifierChord($mods, $up) { $n = @($mods).Count; if ($n -eq 0) { return }; [void]$script:log.Add("mods:$($n):$($up)") }
function Start-Sleep([int]$Milliseconds = 0) { }
${invokeDrag}
function Run-Drag($fx, $fy, $tx, $ty, $mods) {
  $script:log.Clear()
  Invoke-Drag $fx $fy $tx $ty $mods
  $moves = @($script:log | Where-Object { $_ -like 'move:*' }).Count
  return @{ steps = $moves - 1; log = @($script:log) }
}
$out = @{
  small = Run-Drag 100 100 109 100 @()
  exact = Run-Drag 100 100 1060 100 @()
  capped = Run-Drag 100 100 4100 100 @()
  mods = Run-Drag 100 100 200 100 @('ctrl', 'shift')
}
$out | ConvertTo-Json -Compress -Depth 6
`;
    const encoded = Buffer.from(harness, 'utf16le').toString('base64');
    const res = JSON.parse(
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        { encoding: 'utf8', timeout: 30_000 },
      ).trim(),
    ) as Record<string, { steps: number; log: string[] }>;
    // dist 9 -> max(8, ceil(9/8)) = 8 steps; the hover move is not a step.
    expect(res['small']!.steps).toBe(8);
    // dist 960 -> ceil(960/8) = 120 steps exactly.
    expect(res['exact']!.steps).toBe(120);
    // dist 4000 -> ceil(4000/8) = 500, capped at 120.
    expect(res['capped']!.steps).toBe(120);
    // dist 100 -> ceil(100/8) = 13 steps.
    expect(res['mods']!.steps).toBe(13);
    // Hover at the start, press, mods down, the steps, mods up, button-up.
    const modLog = res['mods']!.log;
    expect(modLog[0]).toBe('move:100:100');
    expect(modLog[1]).toBe('btn:left:True');
    expect(modLog[2]).toBe('mods:2:False');
    expect(modLog[modLog.length - 2]).toBe('mods:2:True');
    expect(modLog[modLog.length - 1]).toBe('btn:left:False');
    expect(res['small']!.log[res['small']!.log.length - 1]).toBe('btn:left:False');
  });

  it('checks the destination before the button goes down', () => {
    const dragBlock = driverScript.match(/'drag' \{([\s\S]*?)\r?\n {8}\}\r?\n {8}'scroll'/)?.[1];
    expect(dragBlock).toBeDefined();
    const harness = `
$script:log = New-Object System.Collections.ArrayList
function Test-Target($h, $p, $s, $t) {
  if ($null -eq $t) { return @{ ok = $true } }
  if ($t.y -ge 500) { return @{ ok = $false; reason = "outside: y $($t.y)" } }
  return @{ ok = $true }
}
function Invoke-Drag($fx, $fy, $tx, $ty, $mods) { [void]$script:log.Add('drag-called') }
$exp = @{ hwnd = 1; pid = 1; start_time = '0' }
$fg = @{}
$runDrag = {
  param($toY)
  $script:log.Clear()
  $req = @{ op = 'drag'; from_x = 100; from_y = 100; to_x = 200; to_y = $toY; modifiers = @() }
  switch ($req.op) {
    'drag' {
${dragBlock}
    }
  }
}
$rRefused = & $runDrag 600
$logRefused = @($script:log)
$rAllowed = & $runDrag 200
$logAllowed = @($script:log)
@{ refused = $rRefused; log_refused = $logRefused; allowed = $rAllowed; log_allowed = $logAllowed } |
  ConvertTo-Json -Compress -Depth 6
`;
    const encoded = Buffer.from(harness, 'utf16le').toString('base64');
    const res = JSON.parse(
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        { encoding: 'utf8', timeout: 30_000 },
      ).trim(),
    ) as {
      refused: { ok: boolean; reason?: string };
      log_refused: string[];
      allowed: { ok: boolean };
      log_allowed: string[];
    };
    expect(res.refused.ok).toBe(false);
    expect(res.refused.reason).toMatch(/outside/);
    // The button never went down: a drag ending over another window refuses
    // before pressing (R8).
    expect(res.log_refused).toEqual([]);
    expect(res.allowed.ok).toBe(true);
    expect(res.log_allowed).toEqual(['drag-called']);
  });
});

describe.skipIf(process.platform !== 'win32')('desktopDriver.ps1 focus retry (R6)', () => {
  it('waits for user idle on a fake clock and never sleeps past its budget', () => {
    const waitBody = driverScript.match(/function Wait-UserIdle\([^)]*\) \{[\s\S]*?\r?\n\}/)?.[0];
    expect(waitBody).toBeDefined();
    const harness = `
$script:sleeps = 0
function Start-Sleep([int]$Milliseconds = 0) { $script:sleeps++ }
$script:idleClock = $null
$script:i = 0
$seq = @(1000, 3500)
function Get-IdleMs { return (& $script:idleClock) }
${waitBody}
# The user stops moving after one poll: success, one sleep.
$script:idleClock = { $v = $seq[[Math]::Min($script:i, $seq.Count - 1)]; $script:i++; return $v }
$script:sleeps = 0
$ok1 = Wait-UserIdle 3000 20000
$sleeps1 = $script:sleeps
# The user never stops: the full poll budget (20000/250), then give up.
function Get-IdleMs { return 0 }
$script:sleeps = 0
$ok2 = Wait-UserIdle 3000 20000
$sleeps2 = $script:sleeps
# A wrapped 32-bit idle value reads as idle at once: no TickCount comparison.
function Get-IdleMs { return 4294967295 }
$script:sleeps = 0
$ok3 = Wait-UserIdle 3000 20000
$sleeps3 = $script:sleeps
@{ ok1 = $ok1; sleeps1 = $sleeps1; ok2 = $ok2; sleeps2 = $sleeps2; ok3 = $ok3; sleeps3 = $sleeps3 } |
  ConvertTo-Json -Compress
`;
    const encoded = Buffer.from(harness, 'utf16le').toString('base64');
    const res = JSON.parse(
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        { encoding: 'utf8', timeout: 30_000 },
      ).trim(),
    ) as {
      ok1: boolean;
      sleeps1: number;
      ok2: boolean;
      sleeps2: number;
      ok3: boolean;
      sleeps3: number;
    };
    expect(res.ok1).toBe(true);
    expect(res.sleeps1).toBe(1);
    expect(res.ok2).toBe(false);
    expect(res.sleeps2).toBe(80);
    expect(res.ok3).toBe(true);
    expect(res.sleeps3).toBe(0);
  });
});

describe('desktopDriver.ps1 focus retry wiring (R6)', () => {
  it('retries once after 3 s of idle, capped at 20 s, then refuses unchanged', () => {
    expect(driverScript).toMatch(
      /if \(Wait-UserIdle 3000 20000\) \{ \$focusResult = Focus-Window \$h \}/,
    );
    expect(driverScript).toContain(
      'Windows refused to focus the target (focus lock): ask the user to click the window once, then retry',
    );
  });

  it('the idle maths is 32-bit wrap safe and a failed read reports "not idle"', () => {
    expect(driverScript).toMatch(/unchecked\(\(uint\)Environment\.TickCount - lii\.dwTime\)/);
    expect(driverScript).toMatch(/if \(!GetLastInputInfo\(ref lii\)\) return 0;/);
    // The wait counts polls on the poll interval — never a TickCount comparison,
    // so the 24.9-day clock wrap cannot fool it (R6).
    expect(driverScript).toMatch(/\$polls = \[Math\]::Max\(1, \[int\]\(\$maxMs \/ \$pollMs\)\)/);
  });
});

describe('desktopDriver.ps1 release wiring (Neon fixes 1, 5, 6, 7)', () => {
  it('key_up and mouse_up sit above the Test-Target gate beside release_all', () => {
    // The gate is the default branch's Test-Target call — the only `$chk =`
    // one ($chk2/$chkFrom/$chkTo sit inside cases below it). `switch ($req.op)`
    // would match the OUTER switch above all the ops, not this gate.
    const gateIndex = driverScript.indexOf('$chk = Test-Target');
    expect(gateIndex).toBeGreaterThan(-1);
    expect(driverScript.indexOf("'release_all' {")).toBeLessThan(
      driverScript.indexOf("'key_up' {"),
    );
    expect(driverScript.indexOf("'key_up' {")).toBeLessThan(gateIndex);
    expect(driverScript.indexOf("'mouse_up' {")).toBeLessThan(gateIndex);
  });

  it('Resolve-Key and the key cases read the table through $script:KEYS', () => {
    expect(driverScript).toMatch(
      /function Resolve-Key\(\[string\]\$name\) \{[\s\S]*?\$script:KEYS\.ContainsKey/,
    );
    // Resolve-Key, press and key_down validate through the script-scope table.
    expect(driverScript.match(/\$script:KEYS\.ContainsKey/g)?.length).toBeGreaterThanOrEqual(3);
  });

  it('no case declares a local named $keys that would shadow $KEYS', () => {
    // PowerShell names are case-insensitive: `$keys = @($req.keys)` inside a
    // case shadows the script-scope $KEYS table (Neon fix 1).
    expect(driverScript).not.toMatch(/\$keys = @\(\$req\.keys\)/);
  });

  it('the unknown-key refusal keeps a literal backtick (Neon fix 7)', () => {
    expect(driverScript).toMatch(/character \(`` - = \[/);
  });

  it('backquote resolves to the grave scan code (Neon fix 6)', () => {
    expect(driverScript).toMatch(/'backquote'\s*=\s*@\{ scan = 0x29 \}/);
  });
});
