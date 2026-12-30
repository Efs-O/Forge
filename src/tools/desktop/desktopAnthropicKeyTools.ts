/**
 * Anthropic-shaped key actions (rev 2 §R7): `desktop_key` and
 * `desktop_hold_key`. The `text` argument is a `+`-joined chord, normalized
 * through lane 1's table before the driver sees it, so aliases fold and a
 * system chord asks exactly like `desktop_press` does.
 */
import type { RegisteredTool } from '../ToolRegistry';
import { isWindowsDesktop } from './DesktopDriver';
import { normalizeChordGuarded } from './desktopApprovals';
import { num, str } from './desktopToolArgs';
import type { AnthropicDesktopDriver, AnthropicToolApprovals } from './desktopAnthropicTools';

type ToolApproval = NonNullable<RegisteredTool['approval']>;

/** The chord a `text` argument names: split and normalized, refused when nothing is left. */
function chordOf(args: Record<string, unknown>, toolName: string): string[] {
  const text = str(args, 'text');
  if (text === undefined) throw new Error(`${toolName}: text is required`);
  const keys = normalizeChordGuarded([text]);
  if (keys.length === 0) throw new Error(`${toolName}: text "${text}" names no key`);
  return keys;
}

/** `desktop_key`: press a chord, optionally repeated; the driver puts every key down and up. */
function makeDesktopKeyTool(o: {
  driver: AnthropicDesktopDriver;
  approval: ToolApproval;
}): RegisteredTool {
  const name = 'desktop_key';
  return {
    definition: {
      type: 'function',
      function: {
        name,
        description:
          'Press a key or key combination on the approved target window, e.g. "enter" or ' +
          '"ctrl+s". A system chord (win+*, alt+f4, ctrl+alt+*) always asks for confirmation ' +
          'first.',
        parameters: {
          type: 'object',
          properties: {
            text: {
              type: 'string',
              description:
                'The key or combination to press, joined with "+". Supported: ctrl, alt, shift, ' +
                'win, enter, tab, esc, backspace, delete, space, arrows, home, end, pageup, ' +
                'pagedown, insert, f1-f12, and the single-character punctuation keys.',
            },
            repeat: {
              type: 'integer',
              description: 'How many times to press the chord (1-100; default 1).',
            },
          },
          required: ['text'],
          additionalProperties: false,
        },
      },
    },
    permission: 'desktop',
    advertise: isWindowsDesktop,
    approval: o.approval,
    handler: async (args) => {
      const keys = chordOf(args, name);
      const repeat = num(args, 'repeat');
      if (repeat !== undefined) {
        if (!Number.isInteger(repeat) || repeat < 1 || repeat > 100)
          throw new Error(
            `${name}: repeat must be a whole number from 1 to 100 (got ${JSON.stringify(repeat)})`,
          );
      }
      await o.driver.press(keys, repeat !== undefined ? { repeat } : {});
      const suffix = repeat !== undefined ? ` (${repeat}×)` : '';
      return `Pressed [${keys.join('+')}] on the approved target window${suffix}.`;
    },
  };
}

/**
 * `desktop_hold_key`: put a chord down, wait, and lift it. The wait is an
 * AbortSignal-aware timer in the driver, and the lift runs in its `finally`, so
 * a cancelled call releases the keys at once instead of leaving them stuck.
 */
function makeDesktopHoldKeyTool(o: {
  driver: AnthropicDesktopDriver;
  approval: ToolApproval;
}): RegisteredTool {
  const name = 'desktop_hold_key';
  return {
    definition: {
      type: 'function',
      function: {
        name,
        description:
          'Hold a key or key combination down for duration seconds, then release it, e.g. ' +
          '"ctrl" for 2 seconds. The keys are released even when the call is cancelled.',
        parameters: {
          type: 'object',
          properties: {
            text: {
              type: 'string',
              description:
                'The key or combination to hold, joined with "+". Same names as desktop_key.',
            },
            duration: {
              type: 'number',
              description: 'How long to hold the keys, in seconds (1-300; default 1).',
            },
          },
          required: ['text'],
          additionalProperties: false,
        },
      },
    },
    permission: 'desktop',
    advertise: isWindowsDesktop,
    approval: o.approval,
    handler: async (args, toolCtx) => {
      const keys = chordOf(args, name);
      const duration = num(args, 'duration') ?? 1;
      if (!Number.isFinite(duration) || duration <= 0 || duration > 300)
        throw new Error(
          `${name}: duration must be a number of seconds from 0 up to 300 (got ${JSON.stringify(duration)})`,
        );
      await o.driver.holdKey(keys, duration * 1000, toolCtx?.abortSignal);
      return `Held [${keys.join('+')}] for ${duration} second(s), then released it.`;
    },
  };
}

/** The key family, assembled around one driver and the factory's approvals. */
export function makeDesktopAnthropicKeyTools(o: {
  driver: AnthropicDesktopDriver;
  approvals: AnthropicToolApprovals;
}): RegisteredTool[] {
  return [
    makeDesktopKeyTool({ driver: o.driver, approval: o.approvals.key }),
    makeDesktopHoldKeyTool({ driver: o.driver, approval: o.approvals.holdKey }),
  ];
}
