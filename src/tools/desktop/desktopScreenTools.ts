/** The desktop tools that read the screen and bind the control target: `desktop_capture`, `desktop_windows`, `desktop_focus_window`. */
import type { ContentPart } from '../../llm/types';
import type { MultimodalToolResult, RegisteredTool } from '../ToolRegistry';
import { saveScreenshot } from '../screenshots';
import { assertMonitorIndex, isWindowsDesktop } from './DesktopDriver';
import type { focusApproval } from './desktopApprovals';
import type { PowerShellDesktopDriver } from './PowerShellDesktopDriver';
import { str, windowIdArg } from './desktopToolArgs';

/** The driver calls the capture tool makes — a fake in a tool test supplies exactly these. */
type CaptureDriver = Pick<PowerShellDesktopDriver, 'capture' | 'coversTitle'>;

type CaptureTarget = Parameters<CaptureDriver['capture']>[0];

/** The approval predicate a tool acts on: `RegisteredTool.approval`, minus the "this tool has none" case, which the factory never passes here. */
type ToolApproval = NonNullable<RegisteredTool['approval']>;

/**
 * Which window or display this `desktop_capture` call names, resolved before
 * anything leaves the tool.
 *
 * The monitor index is read raw, not through `num()`: it selects WHICH display
 * gets captured and approved, so `0.5`/`-1`/`Infinity` must be refused here
 * rather than reach PowerShell's `[int]` cast (which turns `0.5` into 0 and
 * captures the primary after the user approved "a monitor").
 */
function resolveCaptureTarget(args: Record<string, unknown>): CaptureTarget {
  const title = str(args, 'window_title');
  const monitorArg = args.monitor;
  const hasMonitor = monitorArg !== undefined && monitorArg !== null;
  const kindArg = args.kind;
  if (kindArg !== undefined && kindArg !== 'window' && kindArg !== 'monitor')
    throw new Error(
      `desktop_capture: kind must be "window" or "monitor" (got ${JSON.stringify(kindArg)})`,
    );
  const kind = kindArg ?? (title ? 'window' : hasMonitor ? 'monitor' : 'window');
  if (kind === 'window') {
    if (!title) throw new Error('desktop_capture: window_title is required for a window capture');
    return { kind: 'window', title };
  }
  if (!hasMonitor)
    throw new Error('desktop_capture: monitor index is required for a monitor capture');
  return { kind: 'monitor', index: assertMonitorIndex(monitorArg) };
}

/** `desktop_capture`: one window or one monitor, returned inline; a window capture binds the approved control target and yields the `capture_id` the input tools reference. */
export function makeDesktopCaptureTool(deps: {
  driver: CaptureDriver;
  approval: ToolApproval;
}): RegisteredTool {
  const { driver, approval } = deps;
  return {
    definition: {
      type: 'function',
      function: {
        name: 'desktop_capture',
        description:
          'Capture a window (by title) or one monitor as an image and return it inline. Needs a vision model; on a text-only model ask the user to switch models before inspecting the captured image. ' +
          'A window capture binds the approved control target (HWND+pid) and returns a capture_id ' +
          'that coordinate actions reference. A monitor capture is read-only (no coordinate actions) ' +
          'and captures exactly ONE display: monitor 0 is the primary, higher indices the other ' +
          'displays in left-to-right order; an index past the last display is refused. ' +
          'The text states the image size, the physical captured region, DPI scale, origin, and coord_space.',
        parameters: {
          type: 'object',
          properties: {
            window_title: {
              type: 'string',
              description: 'Title of the window to capture (exact or substring match).',
            },
            monitor: {
              type: 'integer',
              minimum: 0,
              description:
                'Display index for a single-monitor capture: 0 = primary, 1+ = the other displays sorted left-to-right. A whole number 0 or greater — not a pixel offset, and never the whole virtual desktop. Requires approval on cloud models.',
            },
            kind: {
              type: 'string',
              enum: ['window', 'monitor'],
              description:
                'Capture kind. Defaults to window when window_title is set, monitor when monitor is set.',
            },
          },
          additionalProperties: false,
        },
      },
    },
    permission: 'desktop',
    autoApprove: true,
    advertise: isWindowsDesktop,
    requiresVision: (name) =>
      `Error: desktop_capture needs a vision model; the active model "${name}" is not configured for vision (llama.cpp: set mmproj_path; other providers: declare the vision capability). Ask the user to switch to a vision-capable model before inspecting desktop captures.`,
    approval,
    handler: async (args, toolCtx): Promise<MultimodalToolResult> => {
      const title = str(args, 'window_title');
      const target = resolveCaptureTarget(args);
      const cap = await driver.capture(target, {
        allowNewApproval: title !== undefined && !driver.coversTitle(title),
      });
      const saved = await saveScreenshot(toolCtx?.conversationId, cap.png);
      const originNote = `origin=(${cap.origin.x},${cap.origin.y})`;
      const regionNote = `captured region ${cap.captureWidth}×${cap.captureHeight} physical px`;
      // The monitor branch of the union carries these as required, so a
      // capture that could not name its display never reaches this line —
      // rendering `?` for a missing index would report a successful capture of
      // an unidentified region.
      const kindNote =
        cap.kind === 'window'
          ? `window "${cap.title}" approved (HWND ${cap.approvedHwnd}, pid ${cap.approvedPid})`
          : `monitor ${cap.monitorIndex} of ${cap.monitorCount} (${cap.monitorDevice}; read-only — coordinate actions require a window capture)`;
      const focusNote =
        cap.kind === 'window'
          ? ' Captured without bringing the window forward: call desktop_focus_window before ' +
            'any input action.'
          : '';
      const text =
        `Desktop capture: ${kindNote}, image ${cap.width}×${cap.height} px, ` +
        `${regionNote}, dpi_scale=${cap.dpiScale}, ${originNote}, coord_space=image_px. ` +
        `capture_id=${cap.captureId}. Saved to ${saved}.${focusNote}`;
      const content: ContentPart[] = [
        { type: 'text', text },
        {
          type: 'image_url',
          image_url: { url: `data:image/png;base64,${cap.png.toString('base64')}` },
        },
      ];
      return { text, content };
    },
  };
}

/** `desktop_windows`: every top-level window with its physical rect, and the driver's protocol-error rows for the ones it could not describe. */
export function makeDesktopWindowsTool(deps: {
  driver: Pick<PowerShellDesktopDriver, 'listWindows'>;
}): RegisteredTool {
  const { driver } = deps;
  return {
    definition: {
      type: 'function',
      function: {
        name: 'desktop_windows',
        description:
          'List top-level windows as {id, title, rect} in PHYSICAL pixels (origins can be negative on a monitor left of the primary). Use the title in desktop_focus_window or desktop_capture.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
    },
    permission: 'desktop',
    autoApprove: true,
    advertise: isWindowsDesktop,
    handler: async () => {
      const { windows, skipped } = await driver.listWindows();
      if (windows.length === 0 && skipped.length === 0) return 'No visible windows found.';
      const lines = windows.map(
        (w) => `${w.id}: "${w.title}" (${w.rect.x},${w.rect.y} ${w.rect.width}×${w.rect.height})`,
      );
      if (skipped.length > 0) {
        // Named as a protocol error for those HWNDs, not a generic NOTE: the
        // driver described a window it could not give geometry for, and the
        // model needs to know that is a driver/tool defect rather than a
        // property of the window.
        lines.push(
          `desktop_windows protocol error for ${skipped.length} window(s): ` +
            skipped.join('; ') +
            '. They are on screen but cannot be targeted until the driver reports their rect.',
        );
      }
      return lines.join('\n');
    },
  };
}

/** `desktop_focus_window`: focus a window by title or id and bind it as the control target the input actions are foreground-checked against. */
export function makeDesktopFocusTool(deps: {
  driver: Pick<PowerShellDesktopDriver, 'focusWindow'>;
  focus: ReturnType<typeof focusApproval>;
}): RegisteredTool {
  const { driver, focus } = deps;
  return {
    definition: {
      type: 'function',
      function: {
        name: 'desktop_focus_window',
        description:
          'Focus a window by title or id and approve it as the control target. ' +
          'Subsequent input actions are foreground-checked against this window. ' +
          'Refuses the secure desktop/UAC and the taskbar always, and every editor except the ' +
          'ordinary VS Code `code` process; VS Code needs permissions.desktop.allow_vscode and ' +
          'still confirms each input separately.',
        parameters: {
          type: 'object',
          properties: {
            window_title: {
              type: 'string',
              description:
                'Title of the window to focus: an exact title, or text it contains (case-insensitive, literal). Several matches are refused; pass window_id then.',
            },
            window_id: {
              type: ['string', 'number'],
              description: 'The HWND (from desktop_windows) to focus; a number is accepted too.',
            },
          },
          additionalProperties: false,
        },
      },
    },
    permission: 'desktop',
    advertise: isWindowsDesktop,
    approval: focus.approval,
    handler: async (args) => {
      if (!str(args, 'window_title') && !windowIdArg(args))
        throw new Error('desktop_focus_window: window_title or window_id is required');
      const found = await focus.resolved(args);
      const w = await driver.focusWindow({ kind: 'windowId', id: found.id });
      return `Focused and approved "${w.title}" (HWND ${w.id}). Input actions are now foreground-checked against this window.`;
    },
  };
}
