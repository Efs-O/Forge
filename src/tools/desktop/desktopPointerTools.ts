/** The desktop coordinate-input tools, all aimed at a `desktop_capture` region: `desktop_move_mouse`, `desktop_click`, `desktop_drag`, `desktop_scroll`. */
import type { RegisteredTool } from '../ToolRegistry';
import type { PowerShellDesktopDriver } from './PowerShellDesktopDriver';
import { clickResultLines } from './clickResultText';
import { isWindowsDesktop } from './DesktopDriver';
import {
  capturePointProperties,
  captureTargetProperties,
  coordSpace,
  num,
  pointArgs,
  str,
} from './desktopToolArgs';

/** The approval predicate a tool acts on: `RegisteredTool.approval`, minus the "this tool has none" case, which the factory never passes here. */
type ToolApproval = NonNullable<RegisteredTool['approval']>;

/** The mouse buttons `desktop_click` accepts; anything else is refused instead of reaching the driver. */
function isClickButton(value: unknown): value is 'left' | 'right' | 'middle' {
  return value === 'left' || value === 'right' || value === 'middle';
}

/**
 * One endpoint of a drag. The schema requires all four coordinates, and the
 * driver would otherwise turn a missing one into `NaN` physical pixels and
 * still press the mouse — so the tool refuses the call it cannot aim.
 */
function requiredCoordinate(args: Record<string, unknown>, key: string): number {
  const value = num(args, key);
  if (value === undefined) throw new Error(`desktop_drag: ${key} is required`);
  return value;
}

/** `desktop_move_mouse`: put the cursor at a point in the capture's coordinate space. */
export function makeDesktopMoveMouseTool(deps: {
  driver: Pick<PowerShellDesktopDriver, 'moveMouse'>;
  approval: ToolApproval;
}): RegisteredTool {
  const { driver, approval } = deps;
  return {
    definition: {
      type: 'function',
      function: {
        name: 'desktop_move_mouse',
        description:
          "Move the cursor to x,y in the capture_id's coordinate space. " +
          'Requires a window capture (capture_id from desktop_capture of a window).',
        parameters: {
          type: 'object',
          properties: { ...capturePointProperties },
          required: ['x', 'y', 'capture_id'],
          additionalProperties: false,
        },
      },
    },
    permission: 'desktop',
    autoApprove: true,
    advertise: isWindowsDesktop,
    approval,
    handler: async (args, toolContext) => {
      const { x, y, capId, space } = pointArgs(
        args,
        'desktop_move_mouse',
        toolContext?.isVisionModel,
      );
      await driver.moveMouse(x, y, capId, space);
      return `Moved cursor to (${x},${y}) in ${space}.`;
    },
  };
}

/** `desktop_click`: click (or double-click / right-click) at a point in the capture's coordinate space. */
export function makeDesktopClickTool(deps: {
  driver: Pick<PowerShellDesktopDriver, 'click'>;
  approval: ToolApproval;
}): RegisteredTool {
  const { driver, approval } = deps;
  return {
    definition: {
      type: 'function',
      function: {
        name: 'desktop_click',
        description:
          "Click (or double-click / right-click) at x,y in the capture_id's coordinate space. " +
          'Set consequential=true if the click submits a form, makes a purchase, sends a message, or deletes data.',
        parameters: {
          type: 'object',
          properties: {
            ...capturePointProperties,
            button: {
              type: 'string',
              enum: ['left', 'right', 'middle'],
              description: 'Mouse button (default left).',
            },
            clicks: {
              type: 'integer',
              enum: [1, 2],
              description: '1 = click, 2 = double-click (default 1).',
            },
            consequential: {
              type: 'boolean',
              description:
                'Set true if this click is consequential (submit, purchase, send, delete).',
            },
          },
          required: ['x', 'y', 'capture_id'],
          additionalProperties: false,
        },
      },
    },
    permission: 'desktop',
    advertise: isWindowsDesktop,
    approval,
    handler: async (args, toolContext) => {
      const { x, y, capId, space } = pointArgs(args, 'desktop_click', toolContext?.isVisionModel);
      const button = args.button ?? 'left';
      if (!isClickButton(button))
        throw new Error(
          `desktop_click: button must be left, right or middle (got ${JSON.stringify(args.button)})`,
        );
      const clicks = num(args, 'clicks') ?? 1;
      if (clicks !== 1 && clicks !== 2)
        throw new Error(`desktop_click: clicks must be 1 or 2, got ${clicks}`);
      const result = await driver.click(x, y, { button, clicks }, capId, space);
      return clickResultLines({ result, button, clicks, x, y, space }).join('\n');
    },
  };
}

/** `desktop_drag`: drag between two points in the capture's coordinate space, always releasing the button. */
export function makeDesktopDragTool(deps: {
  driver: Pick<PowerShellDesktopDriver, 'drag'>;
  approval: ToolApproval;
}): RegisteredTool {
  const { driver, approval } = deps;
  return {
    definition: {
      type: 'function',
      function: {
        name: 'desktop_drag',
        description:
          "Drag from (from_x,from_y) to (to_x,to_y) in the capture_id's coordinate space. " +
          'The mouse button is let go even when the drag fails, so nothing is left half-pressed.',
        parameters: {
          type: 'object',
          properties: {
            from_x: {
              type: 'number',
              description: 'X where the drag starts, read off the desktop_capture image.',
            },
            from_y: {
              type: 'number',
              description: 'Y where the drag starts, read off the desktop_capture image.',
            },
            to_x: {
              type: 'number',
              description: 'X where the drag ends, read off the desktop_capture image.',
            },
            to_y: {
              type: 'number',
              description: 'Y where the drag ends, read off the desktop_capture image.',
            },
            ...captureTargetProperties,
          },
          required: ['from_x', 'from_y', 'to_x', 'to_y', 'capture_id'],
          additionalProperties: false,
        },
      },
    },
    permission: 'desktop',
    advertise: isWindowsDesktop,
    approval,
    handler: async (args, toolContext) => {
      if (toolContext?.isVisionModel === false)
        throw new Error(
          'desktop_drag requires a vision model because its capture_id comes from desktop_capture.',
        );
      const from = {
        x: requiredCoordinate(args, 'from_x'),
        y: requiredCoordinate(args, 'from_y'),
      };
      const to = { x: requiredCoordinate(args, 'to_x'), y: requiredCoordinate(args, 'to_y') };
      const capId = str(args, 'capture_id') ?? '';
      const space = coordSpace(args, 'desktop_drag');
      await driver.drag(from, to, capId, space);
      return `Dragged from (${from.x},${from.y}) to (${to.x},${to.y}) in ${space ?? 'image_px'}.`;
    },
  };
}

/** `desktop_scroll`: scroll at a point in the capture's coordinate space by a delta. */
export function makeDesktopScrollTool(deps: {
  driver: Pick<PowerShellDesktopDriver, 'scroll'>;
  approval: ToolApproval;
}): RegisteredTool {
  const { driver, approval } = deps;
  return {
    definition: {
      type: 'function',
      function: {
        name: 'desktop_scroll',
        description:
          "Scroll at (x,y) in the capture_id's coordinate space by (delta_x, delta_y). " +
          'Positive delta_y scrolls down; positive delta_x scrolls right.',
        parameters: {
          type: 'object',
          properties: {
            ...capturePointProperties,
            delta_x: {
              type: 'number',
              description: 'Horizontal scroll amount (default 0).',
            },
            delta_y: {
              type: 'number',
              description: 'Vertical scroll amount (default 0).',
            },
          },
          required: ['x', 'y', 'capture_id'],
          additionalProperties: false,
        },
      },
    },
    permission: 'desktop',
    autoApprove: true,
    advertise: isWindowsDesktop,
    approval,
    handler: async (args, toolContext) => {
      const { x, y, capId, space } = pointArgs(args, 'desktop_scroll', toolContext?.isVisionModel);
      const delta = { x: num(args, 'delta_x') ?? 0, y: num(args, 'delta_y') ?? 0 };
      await driver.scroll(x, y, delta, capId, space);
      return `Scrolled (${delta.x},${delta.y}) at (${x},${y}) in ${space}.`;
    },
  };
}
