/**
 * The desktop tools whose calls can leave input held (plan phase 2, rev 2 §R4).
 * A set of names, not tool definitions: a turn that ran one of them can leave a
 * key or the mouse button down, so `ModelTurn` releases the driver's held input
 * when the turn ends. A turn that ran none of them never touches the driver at
 * all — reading the screen, listing windows, focusing a target and the two
 * read-only actions put nothing down, and releasing after them would start a
 * driver nothing pressed.
 */
import type { ChatMessage, ToolCall } from '../../llm/types';
import { getDesktopDriver } from './PowerShellDesktopDriver';

const DESKTOP_INPUT_TOOLS: ReadonlySet<string> = new Set([
  // `computer_use` (phase 1).
  'desktop_move_mouse',
  'desktop_click',
  'desktop_drag',
  'desktop_scroll',
  'desktop_type',
  'desktop_press',
  // `desktop_actions` (phase 2, rev 2 §R7). The read-only `desktop_zoom` and
  // `desktop_cursor_position` are absent: neither puts anything down.
  'desktop_left_click',
  'desktop_right_click',
  'desktop_middle_click',
  'desktop_double_click',
  'desktop_triple_click',
  'desktop_left_click_drag',
  'desktop_left_mouse_down',
  'desktop_left_mouse_up',
  'desktop_scroll_wheel',
  'desktop_key',
  'desktop_hold_key',
]);

/** Whether a dispatched tool name can leave desktop input held. */
export function isDesktopInputTool(name: string): boolean {
  return DESKTOP_INPUT_TOOLS.has(name);
}

/** The dispatcher a turn's loop calls once per round. */
export type TurnToolDispatcher = (
  calls: ToolCall[],
  messages: ChatMessage[],
) => Promise<{ mutatingSucceeded: boolean }>;

/** One turn's desktop-input guard: the dispatcher it hands the loop, plus the release the turn's end calls. */
export interface DesktopInputGuard {
  dispatch: TurnToolDispatcher;
  releaseAtTurnEnd(): Promise<void>;
}

/**
 * Wraps a turn's dispatcher so every name it runs is noted, and returns the
 * release that turn's end calls (rev 2 §R4). The name comes from the call, not
 * the registry: an aliased or retired name still says which family ran. Held
 * state itself lives in the driver — this only remembers whether the turn earned
 * a release, so a turn that ran no input tool never starts the driver, and on
 * any platform without the Win32 driver it does nothing at all. A failed release
 * is reported through `warnOnce` rather than thrown: the turn's own work is
 * already done, and losing its result over a stuck key would be the wrong trade.
 */
export function createDesktopInputGuard(
  dispatch: TurnToolDispatcher,
  warnOnce: (key: string, message: string) => void,
): DesktopInputGuard {
  let inputRan = false;
  return {
    dispatch: async (calls, messages) => {
      for (const call of calls) {
        if (isDesktopInputTool(call.function.name)) inputRan = true;
      }
      return dispatch(calls, messages);
    },
    async releaseAtTurnEnd() {
      if (!inputRan || process.platform !== 'win32') return;
      try {
        await getDesktopDriver().releaseAll();
      } catch (err) {
        warnOnce(
          'desktop-release',
          `Desktop input release at turn end failed (${
            err instanceof Error ? err.message : String(err)
          }); the driver respawns on the next desktop call.`,
        );
      }
    },
  };
}
