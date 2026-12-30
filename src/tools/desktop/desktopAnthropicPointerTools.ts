/**
 * Anthropic-shaped pointer actions (rev 2 §R7): the five click tools,
 * `desktop_left_click_drag`, the held-button pair and `desktop_scroll_wheel`.
 * Thin adapters over the shared driver: Anthropic's parameter names exactly
 * (`coordinate`, `start_coordinate`, `text` modifiers), with Forge's
 * `capture_id` binding and `consequential` flag alongside.
 */
import type { RegisteredTool } from '../ToolRegistry';
import {
  isWindowsDesktop,
  type DesktopClickOptions,
  type DesktopClickResult,
  type DesktopPoint,
} from './DesktopDriver';
import { clickResultLines } from './clickResultText';
import { normalizeChordGuarded } from './desktopApprovals';
import { captureTargetProperties, coordSpace, num, str } from './desktopToolArgs';
import type { AnthropicDesktopDriver, AnthropicToolApprovals } from './desktopAnthropicTools';

type ToolApproval = NonNullable<RegisteredTool['approval']>;

/** Modifier keys a `text` may hold; aliases are folded by lane 1's normalizeChordKeys (R2). */
const MODIFIER_KEYS = new Set(['shift', 'ctrl', 'alt', 'win']);

/** The vision refusal every coordinate action shares, naming the tool that asked. */
function requireVisionModel(toolName: string, isVisionModel: boolean | undefined): void {
  if (isVisionModel === false)
    throw new Error(
      `${toolName} requires a vision model because its capture_id comes from desktop_capture.`,
    );
}

/** One `[x, y]` pair, refused by name when it is not a pair of finite numbers. */
function parseCoordinate(value: unknown, toolName: string, key: string): DesktopPoint {
  if (!Array.isArray(value) || value.length !== 2)
    throw new Error(`${toolName}: ${key} must be [x, y] (got ${JSON.stringify(value)})`);
  const [x, y] = value;
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y))
    throw new Error(
      `${toolName}: ${key} must be [x, y] with finite numbers (got ${JSON.stringify(value)})`,
    );
  return { x, y };
}

/**
 * The `text` modifiers a click holds: `+`-joined, normalized through lane 1's
 * table, and restricted to modifier keys — a bare key in `text` is refused here
 * rather than reach the driver as a modifier it does not hold down.
 */
function modifiersOf(
  args: Record<string, unknown>,
  toolName: string,
): readonly string[] | undefined {
  const text = str(args, 'text');
  if (text === undefined) return undefined;
  const keys = normalizeChordGuarded([text]);
  for (const key of keys) {
    if (!MODIFIER_KEYS.has(key))
      throw new Error(
        `${toolName}: text may only hold the modifiers shift, ctrl, alt or win ` +
          `(got "${key}" in "${text}")`,
      );
  }
  return keys;
}

/** `capture_id` is required whenever a coordinate is given: without it the driver cannot map image pixels to physical ones. */
function captureIdForCoordinate(args: Record<string, unknown>, toolName: string): string {
  const capId = str(args, 'capture_id');
  if (capId === undefined)
    throw new Error(`${toolName}: capture_id is required when coordinate is given`);
  return capId;
}

/**
 * Return lines for a click at the current cursor: no named point to quote, so
 * the first line says where the click went by button and count, then what the
 * focus did. `clickResultLines` stays untouched — its aim is a point in a
 * capture space, which a cursor click does not have.
 */
function cursorClickLines(result: DesktopClickResult, button: string, clicks: number): string[] {
  const lines = [`Clicked (${button}, ${clicks}×) at the current cursor.`];
  if (!result.focusAfter) {
    const why = result.focusReason ? ` (${result.focusReason})` : '';
    lines.push(
      `Keyboard focus could not be read${why} — do not assume the click focused anything.`,
    );
  } else if (result.focusBefore && result.focusBefore !== result.focusAfter) {
    lines.push(`Keyboard focus moved: ${result.focusBefore} → ${result.focusAfter}.`);
  } else if (result.focusBefore === result.focusAfter) {
    lines.push(
      `Keyboard focus did not move (still ${result.focusAfter}) — a click on a label or a ` +
        "control's border does not focus a field.",
    );
  } else {
    lines.push(
      `Keyboard focus moved to another control of the same kind (still ${result.focusAfter}).`,
    );
  }
  return lines;
}

const COORDINATE_PROPERTY = {
  type: 'array',
  items: { type: 'number' },
  description:
    '[x, y] inside the desktop_capture image (or norm_1000 when coord_space says so). ' +
    'Omit to act at the current cursor.',
};

const MODIFIERS_PROPERTY = {
  type: 'string',
  description:
    'Modifier keys held only for this action, joined with "+": shift, ctrl, alt, win. ' +
    'Released right after the action.',
};

const CONSEQUENTIAL_PROPERTY = {
  type: 'boolean',
  description:
    'Set true if this click submits a form, makes a purchase, sends a message, or deletes data.',
};

/** One of the five click tools: the button and count are fixed by the name; everything else is the shared click contract. */
function makeClickTool(o: {
  name: string;
  button: 'left' | 'right' | 'middle';
  clicks: 1 | 2 | 3;
  description: string;
  driver: AnthropicDesktopDriver;
  approval: ToolApproval;
}): RegisteredTool {
  const { name, button, clicks, description, driver, approval } = o;
  return {
    definition: {
      type: 'function',
      function: {
        name,
        description,
        parameters: {
          type: 'object',
          properties: {
            coordinate: COORDINATE_PROPERTY,
            text: MODIFIERS_PROPERTY,
            ...captureTargetProperties,
            consequential: CONSEQUENTIAL_PROPERTY,
          },
          required: [],
          additionalProperties: false,
        },
      },
    },
    permission: 'desktop',
    advertise: isWindowsDesktop,
    approval,
    handler: async (args, toolCtx) => {
      const modifiers = modifiersOf(args, name);
      const opts: DesktopClickOptions = { button, clicks, ...(modifiers ? { modifiers } : {}) };
      if (args.coordinate === undefined) {
        const result = await driver.clickAtCursor(opts);
        return cursorClickLines(result, button, clicks).join('\n');
      }
      requireVisionModel(name, toolCtx?.isVisionModel);
      const { x, y } = parseCoordinate(args.coordinate, name, 'coordinate');
      const capId = captureIdForCoordinate(args, name);
      const space = coordSpace(args, name) ?? 'image_px';
      const result = await driver.click(x, y, opts, capId, space);
      return clickResultLines({ result, button, clicks, x, y, space }).join('\n');
    },
  };
}

/** `desktop_left_click_drag`: press, move, release — modifiers held only for the drag. */
function makeLeftClickDragTool(o: {
  driver: AnthropicDesktopDriver;
  approval: ToolApproval;
}): RegisteredTool {
  const name = 'desktop_left_click_drag';
  return {
    definition: {
      type: 'function',
      function: {
        name,
        description:
          'Drag the left mouse button from start_coordinate [x, y] to coordinate [x, y] in the ' +
          'desktop_capture image. Hold modifiers with text, e.g. "ctrl" (released when the drag ' +
          'ends). The button is let go even when the drag fails.',
        parameters: {
          type: 'object',
          properties: {
            start_coordinate: {
              type: 'array',
              items: { type: 'number' },
              description: '[x, y] where the drag starts, inside the desktop_capture image.',
            },
            coordinate: {
              type: 'array',
              items: { type: 'number' },
              description: '[x, y] where the drag ends, inside the desktop_capture image.',
            },
            text: MODIFIERS_PROPERTY,
            ...captureTargetProperties,
          },
          required: ['start_coordinate', 'coordinate', 'capture_id'],
          additionalProperties: false,
        },
      },
    },
    permission: 'desktop',
    advertise: isWindowsDesktop,
    approval: o.approval,
    handler: async (args, toolCtx) => {
      requireVisionModel(name, toolCtx?.isVisionModel);
      if (args.start_coordinate === undefined)
        throw new Error(`${name}: start_coordinate is required`);
      if (args.coordinate === undefined) throw new Error(`${name}: coordinate is required`);
      const from = parseCoordinate(args.start_coordinate, name, 'start_coordinate');
      const to = parseCoordinate(args.coordinate, name, 'coordinate');
      const capId = str(args, 'capture_id');
      if (capId === undefined) throw new Error(`${name}: capture_id is required`);
      const space = coordSpace(args, name) ?? 'image_px';
      const modifiers = modifiersOf(args, name);
      await o.driver.drag(from, to, capId, space, modifiers ? { modifiers } : {});
      return `Dragged from (${from.x},${from.y}) to (${to.x},${to.y}) in ${space}.`;
    },
  };
}

/** The held-button pair: no parameters (Anthropic); the button stays down until its twin or the turn-end release. */
function makeMouseButtonTool(o: {
  direction: 'down' | 'up';
  driver: AnthropicDesktopDriver;
  approval: ToolApproval;
}): RegisteredTool {
  const down = o.direction === 'down';
  const name = down ? 'desktop_left_mouse_down' : 'desktop_left_mouse_up';
  return {
    definition: {
      type: 'function',
      function: {
        name,
        description: down
          ? 'Press and hold the left mouse button at the current cursor. It stays held until ' +
            'desktop_left_mouse_up releases it; a turn that ends with the button down releases ' +
            'it at turn end.'
          : 'Release the left mouse button at the current cursor.',
        parameters: {
          type: 'object',
          properties: {},
          required: [],
          additionalProperties: false,
        },
      },
    },
    permission: 'desktop',
    advertise: isWindowsDesktop,
    approval: o.approval,
    handler: async () => {
      if (down) {
        await o.driver.mouseDown();
        return 'Left mouse button pressed down at the current cursor and left held.';
      }
      await o.driver.mouseUp();
      return 'Left mouse button released at the current cursor.';
    },
  };
}

/** Wheel direction to delta; positive delta_y scrolls down, like `desktop_scroll`. */
function scrollDelta(direction: 'up' | 'down' | 'left' | 'right', amount: number): DesktopPoint {
  switch (direction) {
    case 'down':
      return { x: 0, y: amount };
    case 'up':
      return { x: 0, y: -amount };
    case 'right':
      return { x: amount, y: 0 };
    case 'left':
      return { x: -amount, y: 0 };
  }
}

/** `desktop_scroll_wheel`: the wheel scrolls in a direction by a tick count, at a point or at the cursor. */
function makeScrollWheelTool(o: {
  driver: AnthropicDesktopDriver;
  approval: ToolApproval;
}): RegisteredTool {
  const name = 'desktop_scroll_wheel';
  return {
    definition: {
      type: 'function',
      function: {
        name,
        description:
          'Scroll the wheel in scroll_direction (up, down, left or right) by scroll_amount ticks. ' +
          'With coordinate [x, y], it scrolls inside the desktop_capture image; without it, at ' +
          'the current cursor. Hold modifiers with text, e.g. "shift".',
        parameters: {
          type: 'object',
          properties: {
            scroll_direction: {
              type: 'string',
              enum: ['up', 'down', 'left', 'right'],
              description: 'Which way the wheel scrolls.',
            },
            scroll_amount: {
              type: 'number',
              description: 'How many ticks to scroll (a positive number).',
            },
            coordinate: COORDINATE_PROPERTY,
            text: MODIFIERS_PROPERTY,
            ...captureTargetProperties,
          },
          required: ['scroll_direction', 'scroll_amount'],
          additionalProperties: false,
        },
      },
    },
    permission: 'desktop',
    autoApprove: true,
    advertise: isWindowsDesktop,
    approval: o.approval,
    handler: async (args, toolCtx) => {
      const direction = args.scroll_direction;
      if (
        direction !== 'up' &&
        direction !== 'down' &&
        direction !== 'left' &&
        direction !== 'right'
      )
        throw new Error(
          `${name}: scroll_direction must be up, down, left or right (got ${JSON.stringify(direction)})`,
        );
      const amount = num(args, 'scroll_amount');
      if (amount === undefined) throw new Error(`${name}: scroll_amount is required`);
      if (!Number.isFinite(amount) || amount <= 0)
        throw new Error(
          `${name}: scroll_amount must be a positive number of ticks (got ${amount})`,
        );
      const delta = scrollDelta(direction, amount);
      const modifiers = modifiersOf(args, name);
      if (args.coordinate === undefined) {
        await o.driver.scrollAtCursor(delta, modifiers ? { modifiers } : {});
        return `Scrolled ${direction} by ${amount} tick(s) at the current cursor.`;
      }
      requireVisionModel(name, toolCtx?.isVisionModel);
      const { x, y } = parseCoordinate(args.coordinate, name, 'coordinate');
      const capId = captureIdForCoordinate(args, name);
      const space = coordSpace(args, name) ?? 'image_px';
      await o.driver.scroll(x, y, delta, capId, space, modifiers ? { modifiers } : {});
      return `Scrolled ${direction} by ${amount} tick(s) at (${x},${y}) in ${space}.`;
    },
  };
}

/** The pointer family, assembled around one driver and the factory's approvals. */
export function makeDesktopAnthropicPointerTools(o: {
  driver: AnthropicDesktopDriver;
  approvals: AnthropicToolApprovals;
}): RegisteredTool[] {
  const { driver, approvals } = o;
  return [
    makeClickTool({
      name: 'desktop_left_click',
      button: 'left',
      clicks: 1,
      description:
        'Click the left mouse button at coordinate [x, y] in the desktop_capture image. Omit ' +
        'coordinate to click at the current cursor. Hold modifiers with text, e.g. "ctrl+shift" ' +
        '(released right after the click).',
      driver,
      approval: approvals.clicks.desktop_left_click,
    }),
    makeClickTool({
      name: 'desktop_right_click',
      button: 'right',
      clicks: 1,
      description:
        'Right-click (the context menu button) at coordinate [x, y] in the desktop_capture ' +
        'image. Omit coordinate to click at the current cursor.',
      driver,
      approval: approvals.clicks.desktop_right_click,
    }),
    makeClickTool({
      name: 'desktop_middle_click',
      button: 'middle',
      clicks: 1,
      description:
        'Middle-click (the wheel button) at coordinate [x, y] in the desktop_capture image. ' +
        'Omit coordinate to click at the current cursor.',
      driver,
      approval: approvals.clicks.desktop_middle_click,
    }),
    makeClickTool({
      name: 'desktop_double_click',
      button: 'left',
      clicks: 2,
      description:
        'Double-click (two clicks in quick succession) at coordinate [x, y] in the ' +
        'desktop_capture image. Omit coordinate to double-click at the current cursor.',
      driver,
      approval: approvals.clicks.desktop_double_click,
    }),
    makeClickTool({
      name: 'desktop_triple_click',
      button: 'left',
      clicks: 3,
      description:
        'Triple-click (three clicks in quick succession) at coordinate [x, y] in the ' +
        'desktop_capture image. Omit coordinate to triple-click at the current cursor.',
      driver,
      approval: approvals.clicks.desktop_triple_click,
    }),
    makeLeftClickDragTool({ driver, approval: approvals.drag }),
    makeMouseButtonTool({ direction: 'down', driver, approval: approvals.mouseDown }),
    makeMouseButtonTool({ direction: 'up', driver, approval: approvals.mouseUp }),
    makeScrollWheelTool({ driver, approval: approvals.scrollWheel }),
  ];
}
