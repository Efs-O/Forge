/** The desktop text-input tools, sent to the approved target window: `desktop_type` and `desktop_press`. */
import type { RegisteredTool } from '../ToolRegistry';
import type { PowerShellDesktopDriver } from './PowerShellDesktopDriver';
import { isWindowsDesktop } from './DesktopDriver';

/** The approval predicate a tool acts on: `RegisteredTool.approval`, minus the "this tool has none" case, which the factory never passes here. */
type ToolApproval = NonNullable<RegisteredTool['approval']>;

/**
 * The chord `desktop_press` will send. The schema says the list is key names,
 * and the driver maps each one, so a non-string element is refused here rather
 * than reach PowerShell as a blank key.
 */
function keyList(args: Record<string, unknown>): string[] {
  const keys = args.keys;
  if (!Array.isArray(keys) || keys.length === 0)
    throw new Error('desktop_press: keys array is required');
  const names: string[] = [];
  for (const key of keys) {
    if (typeof key !== 'string')
      throw new Error(`desktop_press: keys must all be key names (got ${JSON.stringify(key)})`);
    names.push(key);
  }
  return names;
}

/** `desktop_type`: type text into the approved target window, as characters so the target's keyboard layout decides what lands. */
export function makeDesktopTypeTool(deps: {
  driver: Pick<PowerShellDesktopDriver, 'typeText'>;
  approval: ToolApproval;
}): RegisteredTool {
  const { driver, approval } = deps;
  return {
    definition: {
      type: 'function',
      function: {
        name: 'desktop_type',
        description:
          'Type text into the approved target window: the text arrives as characters, so symbols ' +
          'and accents land whatever keyboard layout that window uses. ' +
          'Set consequential=true if the text submits a form, sends a message, or deletes data.',
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'The text to type.' },
            consequential: {
              type: 'boolean',
              description: 'Set true if this text is consequential.',
            },
          },
          required: ['text'],
          additionalProperties: false,
        },
      },
    },
    permission: 'desktop',
    advertise: isWindowsDesktop,
    approval,
    handler: async (args) => {
      const text = typeof args.text === 'string' ? args.text : undefined;
      if (text === undefined) throw new Error('desktop_type: text is required');
      await driver.typeText(text);
      return `Typed ${text.length} character(s) into the approved target window.`;
    },
  };
}

/** `desktop_press`: press a chord of key names on the approved target window; a system chord always asks first. */
export function makeDesktopPressTool(deps: {
  driver: Pick<PowerShellDesktopDriver, 'press'>;
  approval: ToolApproval;
}): RegisteredTool {
  const { driver, approval } = deps;
  return {
    definition: {
      type: 'function',
      function: {
        name: 'desktop_press',
        description:
          'Press a chord of key names (e.g. ["ctrl","c"]) on the approved target window. ' +
          'System chords (win+*, alt+f4, ctrl+alt+*) always require explicit confirmation.',
        parameters: {
          type: 'object',
          properties: {
            keys: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Key names in press order. Supported: ctrl, alt, shift, win, enter, tab, esc, escape, ' +
                'backspace, delete, del, space, up, down, left, right, home, end, pageup, pagedown, ' +
                'insert, f1-f12.',
            },
          },
          required: ['keys'],
          additionalProperties: false,
        },
      },
    },
    permission: 'desktop',
    advertise: isWindowsDesktop,
    approval,
    handler: async (args) => {
      const keys = keyList(args);
      await driver.press(keys);
      return `Pressed [${keys.join('+')}] on the approved target window.`;
    },
  };
}
