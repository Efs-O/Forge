/**
 * Anthropic-shaped desktop actions (plan phase 2, rev 2 §R7/R10): the thirteen
 * tools' parameter names exactly, the capture_id rule, vision gating, system
 * chord asks, modifier pass-through, hold-key cancellation, the read-only pair,
 * and the turn-end release (R4) that ModelTurn's finally drives.
 */
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  releaseAll: vi.fn(async () => undefined),
  dispatchCalls: [] as import('../../src/llm/types').ToolCall[],
}));

vi.mock('../../src/tools/desktop/PowerShellDesktopDriver', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/tools/desktop/PowerShellDesktopDriver')>();
  return { ...actual, getDesktopDriver: () => ({ releaseAll: h.releaseAll }) };
});

vi.mock('../../src/agent/ToolCallingLoop', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agent/ToolCallingLoop')>();
  return {
    ...actual,
    runToolCallingLoop: vi.fn(async (options: Parameters<typeof actual.runToolCallingLoop>[0]) => {
      if (h.dispatchCalls.length > 0) {
        await options.dispatchToolCalls(h.dispatchCalls, []);
      }
      return {
        finishReason: 'end_turn',
        finalText: 'done',
        rounds: 1,
        repeatedCall: false,
        hitRoundCap: false,
      };
    }),
  };
});

vi.mock('../../src/tools/screenshots', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/tools/screenshots')>();
  return { ...actual, saveScreenshot: vi.fn(async () => 'C:/fake/screenshots/zoom.png') };
});

import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import type { ToolDispatch } from '../../src/sidebar/toolDispatch/ToolDispatch';
import { runModelTurn, type ModelTurnContext } from '../../src/sidebar/turn/ModelTurn';
import { TurnLifecycle } from '../../src/sidebar/turn/TurnLifecycle';
import type { ToolCall } from '../../src/llm/types';
import { ToolFailureTracker } from '../../src/tools/StripTools';
import type { RegisteredTool, ToolHandlerResult } from '../../src/tools/toolContract';
import { ToolRegistry } from '../../src/tools/ToolRegistry';
import type { DesktopClickResult } from '../../src/tools/desktop/DesktopDriver';
import {
  makeDesktopAnthropicActionTools,
  type AnthropicDesktopDriver,
} from '../../src/tools/desktop/desktopAnthropicTools';
import {
  createDesktopInputGuard,
  isDesktopInputTool,
} from '../../src/tools/desktop/desktopInputTools';
import { testConfig } from '../support/configFixture';

/** The thirteen R7 tools, in factory order. */
const ANTHROPIC_TOOLS = [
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
  'desktop_zoom',
  'desktop_cursor_position',
];

const CLICK_TOOLS = ANTHROPIC_TOOLS.slice(0, 5);

/** A click result where focus did not move: the quietest honest result. */
const QUIET_CLICK = { focusBefore: 'Edit', focusAfter: 'Edit' };

type FakeDriver = AnthropicDesktopDriver & {
  /** Every driver call, in order, as one line each. */
  calls: string[];
  /** Method names whose next call throws, for the error paths. */
  failNext: Set<string>;
  /** The result `click` and `clickAtCursor` answer with; tests set it per case. */
  clickResult: DesktopClickResult;
};

function makeFakeDriver(): FakeDriver {
  const calls: string[] = [];
  const failNext = new Set<string>();
  const step = (name: string, line: string): void => {
    calls.push(line);
    if (failNext.delete(name)) throw new Error(`${name} failed`);
  };
  const driver: FakeDriver = {
    calls,
    failNext,
    clickResult: QUIET_CLICK,
    press: async (keys, opts) => {
      step('press', `press ${keys.join('+')}${opts?.repeat ? ` x${opts.repeat}` : ''}`);
    },
    keyDown: async (keys) => {
      step('keyDown', `keyDown ${keys.join('+')}`);
    },
    keyUp: async (keys) => {
      step('keyUp', `keyUp ${keys.join('+')}`);
    },
    holdKey: async (keys, ms, signal) => {
      calls.push(`hold ${keys.join('+')} ${ms}ms signal=${signal ? 'given' : 'none'}`);
      if (failNext.delete('holdKey')) throw new Error('holdKey failed');
    },
    click: async (x, y, opts, capId, space) => {
      step(
        'click',
        `click ${x},${y} ${opts.button ?? 'left'} x${opts.clicks ?? 1} ` +
          `[${opts.modifiers?.join('+') ?? ''}] ${capId} ${space ?? '-'}`,
      );
      return driver.clickResult;
    },
    drag: async (from, to, capId, space, opts) => {
      step(
        'drag',
        `drag ${from.x},${from.y}->${to.x},${to.y} ${capId} ${space ?? '-'} ` +
          `[${opts?.modifiers?.join('+') ?? ''}]`,
      );
    },
    scroll: async (x, y, delta, capId, space, opts) => {
      step(
        'scroll',
        `scroll ${x},${y} ${delta.x},${delta.y} ${capId} ${space ?? '-'} ` +
          `[${opts?.modifiers?.join('+') ?? ''}]`,
      );
    },
    clickAtCursor: async (opts) => {
      step(
        'clickAtCursor',
        `clickAtCursor ${opts.button ?? 'left'} x${opts.clicks ?? 1} ` +
          `[${opts.modifiers?.join('+') ?? ''}]`,
      );
      return driver.clickResult;
    },
    scrollAtCursor: async (delta, opts) => {
      step(
        'scrollAtCursor',
        `scrollAtCursor ${delta.x},${delta.y} [${opts?.modifiers?.join('+') ?? ''}]`,
      );
    },
    mouseDown: async () => {
      step('mouseDown', 'mouseDown');
    },
    mouseUp: async () => {
      step('mouseUp', 'mouseUp');
    },
    cursorPosition: async () => {
      calls.push('cursorPosition');
      return { x: 100, y: 200 };
    },
    zoom: async (region, capId) => {
      calls.push(`zoom ${region.join(',')} ${capId}`);
      if (failNext.delete('zoom')) throw new Error('zoom failed');
      return {
        png: Buffer.from('png-bytes'),
        width: 8,
        height: 6,
        captureWidth: 16,
        captureHeight: 12,
        origin: { x: region[0], y: region[1] },
        dpiScale: 1,
      };
    },
    releaseAll: async () => {
      step('releaseAll', 'releaseAll');
    },
    approvedTarget: () => undefined,
    captureTarget: () => undefined,
  };
  return driver;
}

function makeTools(): { tools: RegisteredTool[]; driver: FakeDriver } {
  const driver = makeFakeDriver();
  return { tools: makeDesktopAnthropicActionTools({ driver }), driver };
}

function toolNamed(tools: RegisteredTool[], name: string): RegisteredTool {
  const tool = tools.find((t) => t.definition.function.name === name);
  if (!tool) throw new Error(`${name} is not registered`);
  return tool;
}

type Params = {
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
};

const paramsOf = (tool: RegisteredTool): Params => tool.definition.function.parameters as Params;

/** The handler's text answer, whatever result shape carried it. */
const resultText = (out: ToolHandlerResult): string => (typeof out === 'string' ? out : out.text);

function toolCall(name: string): ToolCall {
  return { id: `call-${name}`, type: 'function', function: { name, arguments: '{}' } };
}

describe('the thirteen Anthropic-shaped tools (R7)', () => {
  it('registers exactly the R7 names, all under the desktop permission', () => {
    const { tools } = makeTools();
    expect(tools.map((t) => t.definition.function.name)).toEqual(ANTHROPIC_TOOLS);
    for (const tool of tools) {
      expect(tool.permission).toBe('desktop');
      expect(tool.advertise).toBeTypeOf('function');
      expect(tool.definition.function.parameters).toMatchObject({ type: 'object' });
    }
  });

  it("the five click tools carry Anthropic's parameter names exactly", () => {
    const { tools } = makeTools();
    for (const name of CLICK_TOOLS) {
      const p = paramsOf(toolNamed(tools, name));
      expect(Object.keys(p.properties).sort()).toEqual([
        'capture_id',
        'consequential',
        'coord_space',
        'coordinate',
        'text',
      ]);
      expect(p.required).toEqual([]);
      expect(p.additionalProperties).toBe(false);
    }
  });

  it('drag, wheel, keys and zoom carry their own exact shapes', () => {
    const { tools } = makeTools();
    const drag = paramsOf(toolNamed(tools, 'desktop_left_click_drag'));
    expect(Object.keys(drag.properties).sort()).toEqual([
      'capture_id',
      'coord_space',
      'coordinate',
      'start_coordinate',
      'text',
    ]);
    expect(drag.required).toEqual(['start_coordinate', 'coordinate', 'capture_id']);

    const wheel = paramsOf(toolNamed(tools, 'desktop_scroll_wheel'));
    expect(Object.keys(wheel.properties).sort()).toEqual([
      'capture_id',
      'coord_space',
      'coordinate',
      'scroll_amount',
      'scroll_direction',
      'text',
    ]);
    expect(wheel.required).toEqual(['scroll_direction', 'scroll_amount']);

    const key = paramsOf(toolNamed(tools, 'desktop_key'));
    expect(Object.keys(key.properties).sort()).toEqual(['repeat', 'text']);
    expect(key.required).toEqual(['text']);

    const hold = paramsOf(toolNamed(tools, 'desktop_hold_key'));
    expect(Object.keys(hold.properties).sort()).toEqual(['duration', 'text']);
    expect(hold.required).toEqual(['text']);

    const zoom = paramsOf(toolNamed(tools, 'desktop_zoom'));
    expect(Object.keys(zoom.properties).sort()).toEqual(['capture_id', 'region']);
    expect(zoom.required).toEqual(['region', 'capture_id']);
  });

  it('the held-button pair and the cursor read take no parameters', () => {
    const { tools } = makeTools();
    for (const name of [
      'desktop_left_mouse_down',
      'desktop_left_mouse_up',
      'desktop_cursor_position',
    ]) {
      const p = paramsOf(toolNamed(tools, name));
      expect(p.properties).toEqual({});
      expect(p.required).toEqual([]);
      expect(p.additionalProperties).toBe(false);
    }
  });
});

describe('the capture_id rule', () => {
  it('a click with coordinate but no capture_id is refused by name', async () => {
    const { tools, driver } = makeTools();
    await expect(
      toolNamed(tools, 'desktop_left_click').handler({ coordinate: [10, 20] }),
    ).rejects.toThrow('desktop_left_click: capture_id is required when coordinate is given');
    expect(driver.calls).toEqual([]);
  });

  it('a click without coordinate acts at the current cursor, capture-free', async () => {
    const { tools, driver } = makeTools();
    const out = await toolNamed(tools, 'desktop_left_click').handler({});
    expect(resultText(out)).toContain('Clicked (left, 1×) at the current cursor.');
    expect(driver.calls).toEqual(['clickAtCursor left x1 []']);
  });

  it('the wheel and drag refuse a missing capture_id the same way', async () => {
    const { tools, driver } = makeTools();
    await expect(
      toolNamed(tools, 'desktop_scroll_wheel').handler({
        scroll_direction: 'down',
        scroll_amount: 2,
        coordinate: [4, 5],
      }),
    ).rejects.toThrow('desktop_scroll_wheel: capture_id is required when coordinate is given');
    await expect(
      toolNamed(tools, 'desktop_left_click_drag').handler({
        start_coordinate: [1, 2],
        coordinate: [3, 4],
      }),
    ).rejects.toThrow('desktop_left_click_drag: capture_id is required');
    expect(driver.calls).toEqual([]);
  });

  it('a coordinate click binds the capture and the space it names', async () => {
    const { tools, driver } = makeTools();
    const out = await toolNamed(tools, 'desktop_left_click').handler({
      coordinate: [10, 20],
      capture_id: 'cap-1',
    });
    expect(resultText(out)).toContain('Clicked (left, 1×) at (10,20) in image_px.');
    expect(driver.calls).toEqual(['click 10,20 left x1 [] cap-1 image_px']);
  });

  it('a coordinate that is not a pair of finite numbers is refused by name', async () => {
    const { tools, driver } = makeTools();
    await expect(
      toolNamed(tools, 'desktop_left_click').handler({ coordinate: [1, 2, 3], capture_id: 'c' }),
    ).rejects.toThrow('coordinate must be [x, y]');
    await expect(
      toolNamed(tools, 'desktop_left_click').handler({ coordinate: ['a', 2], capture_id: 'c' }),
    ).rejects.toThrow('finite numbers');
    expect(driver.calls).toEqual([]);
  });

  it('a coord_space that is neither enum member is refused by name', async () => {
    const { tools } = makeTools();
    await expect(
      toolNamed(tools, 'desktop_left_click').handler({
        coordinate: [1, 2],
        capture_id: 'c',
        coord_space: 'pixels',
      }),
    ).rejects.toThrow('coord_space must be "image_px" or "norm_1000"');
  });
});

describe('vision gating', () => {
  it('a coordinate action on a text-only model is refused by name', async () => {
    const { tools, driver } = makeTools();
    const ctx = { beforeMutate: () => undefined, isVisionModel: false };
    await expect(
      toolNamed(tools, 'desktop_left_click').handler({ coordinate: [1, 2], capture_id: 'c' }, ctx),
    ).rejects.toThrow('desktop_left_click requires a vision model');
    await expect(
      toolNamed(tools, 'desktop_left_click_drag').handler(
        { start_coordinate: [1, 2], coordinate: [3, 4], capture_id: 'c' },
        ctx,
      ),
    ).rejects.toThrow('desktop_left_click_drag requires a vision model');
    await expect(
      toolNamed(tools, 'desktop_scroll_wheel').handler(
        { scroll_direction: 'down', scroll_amount: 1, coordinate: [1, 2], capture_id: 'c' },
        ctx,
      ),
    ).rejects.toThrow('desktop_scroll_wheel requires a vision model');
    expect(driver.calls).toEqual([]);
  });

  it('the held-button pair and the key tools need no vision', async () => {
    const { tools, driver } = makeTools();
    const ctx = { beforeMutate: () => undefined, isVisionModel: false };
    await toolNamed(tools, 'desktop_left_mouse_down').handler({}, ctx);
    await toolNamed(tools, 'desktop_key').handler({ text: 'enter' }, ctx);
    expect(driver.calls).toEqual(['mouseDown', 'press enter']);
  });
});

describe('modifiers', () => {
  it('text modifiers fold through the chord table and reach the driver', async () => {
    const { tools, driver } = makeTools();
    await toolNamed(tools, 'desktop_left_click').handler({ text: 'ctrl+shift' });
    expect(driver.calls).toEqual(['clickAtCursor left x1 [ctrl+shift]']);
  });

  it('a bare key in text is refused as a modifier, before the driver runs', async () => {
    const { tools, driver } = makeTools();
    await expect(
      toolNamed(tools, 'desktop_left_click').handler({ text: 'ctrl+a' }),
    ).rejects.toThrow('text may only hold the modifiers shift, ctrl, alt or win');
    expect(driver.calls).toEqual([]);
  });

  it('a driver failure still carried the modifiers the driver releases', async () => {
    const { tools, driver } = makeTools();
    driver.failNext.add('click');
    await expect(
      toolNamed(tools, 'desktop_left_click').handler({
        coordinate: [5, 6],
        capture_id: 'c1',
        text: 'ctrl',
      }),
    ).rejects.toThrow('click failed');
    expect(driver.calls).toEqual(['click 5,6 left x1 [ctrl] c1 image_px']);
  });

  it('the drag and the wheel carry modifiers the same way', async () => {
    const { tools, driver } = makeTools();
    await toolNamed(tools, 'desktop_left_click_drag').handler({
      start_coordinate: [1, 2],
      coordinate: [3, 4],
      capture_id: 'c1',
      text: 'shift',
    });
    await toolNamed(tools, 'desktop_scroll_wheel').handler({
      scroll_direction: 'down',
      scroll_amount: 1,
      text: 'ctrl',
    });
    expect(driver.calls).toEqual([
      'drag 1,2->3,4 c1 image_px [shift]',
      'scrollAtCursor 0,1 [ctrl]',
    ]);
  });

  it('right-side modifiers reach the driver with their side', async () => {
    // keepSides: AltGr is ralt (VK_RMENU on non-US layouts) and Control_R is
    // rctrl, so the driver sends the side-specific virtual keys instead of the
    // left ones (plan R2/R5).
    const { tools, driver } = makeTools();
    await toolNamed(tools, 'desktop_key').handler({ text: 'AltGr+e' });
    await toolNamed(tools, 'desktop_hold_key').handler({ text: 'Control_R' });
    await toolNamed(tools, 'desktop_left_click').handler({ text: 'Alt_R' });
    await toolNamed(tools, 'desktop_left_click').handler({ text: 'Control_R' });
    expect(driver.calls).toEqual([
      'press ralt+e',
      'hold rctrl 1000ms signal=none',
      'clickAtCursor left x1 [ralt]',
      'clickAtCursor left x1 [rctrl]',
    ]);
  });
});

describe('the cursor-click focus lines', () => {
  it('names the focus when it could not be read before the click', async () => {
    const { tools, driver } = makeTools();
    driver.clickResult = { focusBefore: '', focusAfter: 'Edit' };
    const out = await toolNamed(tools, 'desktop_left_click').handler({});
    expect(resultText(out)).toBe(
      'Clicked (left, 1×) at the current cursor.\n' +
        'Keyboard focus is now Edit (it could not be read before the click).',
    );
  });

  it('names a move between two controls of the same class by HWND', async () => {
    // Two fields in one dialog share the class `Edit`; only the HWND tells them
    // apart, so the move must not read as "did not move".
    const { tools, driver } = makeTools();
    driver.clickResult = {
      focusBefore: 'Edit',
      focusAfter: 'Edit',
      focusBeforeHwnd: '1111',
      focusAfterHwnd: '2222',
    };
    const out = await toolNamed(tools, 'desktop_left_click').handler({});
    expect(resultText(out)).toBe(
      'Clicked (left, 1×) at the current cursor.\n' +
        'Keyboard focus moved to another control of the same kind (still Edit).',
    );
  });
});

describe('the click approvals', () => {
  it('consequential clicks ask, ordinary ones do not', async () => {
    const { tools } = makeTools();
    const tool = toolNamed(tools, 'desktop_left_click');
    expect(await tool.approval?.({})).toBeUndefined();
    const asked = await tool.approval?.({ consequential: true });
    expect(asked).toMatchObject({ dangerous: true });
    expect(asked?.detail).toContain('Consequential desktop_left_click');
  });

  it('every click variant carries its own button name in the prompt', async () => {
    const { tools } = makeTools();
    const double = await toolNamed(tools, 'desktop_double_click').approval?.({
      consequential: true,
    });
    expect(double?.detail).toContain('Consequential desktop_double_click');
    const middle = await toolNamed(tools, 'desktop_middle_click').approval?.({
      consequential: true,
    });
    expect(middle?.detail).toContain('Consequential desktop_middle_click');
  });
});

describe('the key tools', () => {
  it('a system chord asks exactly like desktop_press does', async () => {
    const { tools } = makeTools();
    const key = toolNamed(tools, 'desktop_key');
    const asked = await key.approval?.({ text: 'alt+f4' });
    expect(asked).toMatchObject({ dangerous: true });
    expect(asked?.detail).toContain('System chord [alt+f4] — confirm before pressing');
    expect(await key.approval?.({ text: 'ctrl+s' })).toBeUndefined();
    const hold = toolNamed(tools, 'desktop_hold_key');
    const holdAsked = await hold.approval?.({ text: 'win+r' });
    expect(holdAsked?.detail).toContain('System chord [win+r] — confirm before holding');
    expect(await hold.approval?.({ text: 'enter' })).toBeUndefined();
  });

  it('desktop_key presses the normalized chord and reports the repeat', async () => {
    const { tools, driver } = makeTools();
    const out = await toolNamed(tools, 'desktop_key').handler({ text: 'ctrl+s' });
    expect(resultText(out)).toContain('Pressed [ctrl+s] on the approved target window');
    await toolNamed(tools, 'desktop_key').handler({ text: 'enter', repeat: 3 });
    expect(driver.calls).toEqual(['press ctrl+s', 'press enter x3']);
  });

  it('desktop_key refuses text that is missing or empty', async () => {
    const { tools, driver } = makeTools();
    await expect(toolNamed(tools, 'desktop_key').handler({})).rejects.toThrow('text is required');
    await expect(toolNamed(tools, 'desktop_key').handler({ text: '' })).rejects.toThrow(
      'text is required',
    );
    expect(driver.calls).toEqual([]);
  });

  it('desktop_key refuses a repeat outside 1-100', async () => {
    const { tools, driver } = makeTools();
    for (const repeat of [0, 101, 1.5]) {
      await expect(
        toolNamed(tools, 'desktop_key').handler({ text: 'enter', repeat }),
      ).rejects.toThrow('repeat must be a whole number from 1 to 100');
    }
    expect(driver.calls).toEqual([]);
  });

  it('desktop_hold_key holds for the duration in ms and threads the abort signal', async () => {
    const { tools, driver } = makeTools();
    const ac = new AbortController();
    const out = await toolNamed(tools, 'desktop_hold_key').handler(
      { text: 'ctrl', duration: 2 },
      { beforeMutate: () => undefined, abortSignal: ac.signal },
    );
    expect(resultText(out)).toContain('Held [ctrl] for 2 second(s)');
    expect(driver.calls).toEqual(['hold ctrl 2000ms signal=given']);
  });

  it('desktop_hold_key defaults to one second and refuses durations outside 0-300', async () => {
    const { tools, driver } = makeTools();
    await toolNamed(tools, 'desktop_hold_key').handler({ text: 'ctrl' });
    for (const duration of [0, -1, 301]) {
      await expect(
        toolNamed(tools, 'desktop_hold_key').handler({ text: 'ctrl', duration }),
      ).rejects.toThrow('duration must be a number of seconds from 0 up to 300');
    }
    expect(driver.calls).toEqual(['hold ctrl 1000ms signal=none']);
  });
});

describe('the pointer pair and the wheel', () => {
  it('the mouse pair presses and releases at the cursor', async () => {
    const { tools, driver } = makeTools();
    const down = await toolNamed(tools, 'desktop_left_mouse_down').handler({});
    expect(resultText(down)).toContain('pressed down at the current cursor and left held');
    const up = await toolNamed(tools, 'desktop_left_mouse_up').handler({});
    expect(resultText(up)).toContain('released at the current cursor');
    expect(driver.calls).toEqual(['mouseDown', 'mouseUp']);
  });

  it('the wheel maps each direction to its delta, at the cursor or at a point', async () => {
    const { tools, driver } = makeTools();
    await toolNamed(tools, 'desktop_scroll_wheel').handler({
      scroll_direction: 'down',
      scroll_amount: 3,
    });
    await toolNamed(tools, 'desktop_scroll_wheel').handler({
      scroll_direction: 'up',
      scroll_amount: 2,
    });
    await toolNamed(tools, 'desktop_scroll_wheel').handler({
      scroll_direction: 'left',
      scroll_amount: 1,
    });
    await toolNamed(tools, 'desktop_scroll_wheel').handler({
      scroll_direction: 'right',
      scroll_amount: 4,
      coordinate: [7, 8],
      capture_id: 'c9',
    });
    expect(driver.calls).toEqual([
      'scrollAtCursor 0,3 []',
      'scrollAtCursor 0,-2 []',
      'scrollAtCursor -1,0 []',
      'scroll 7,8 4,0 c9 image_px []',
    ]);
  });

  it('the wheel refuses a bad direction or amount before the driver runs', async () => {
    const { tools, driver } = makeTools();
    await expect(
      toolNamed(tools, 'desktop_scroll_wheel').handler({
        scroll_direction: 'diagonal',
        scroll_amount: 1,
      }),
    ).rejects.toThrow('scroll_direction must be up, down, left or right');
    await expect(
      toolNamed(tools, 'desktop_scroll_wheel').handler({ scroll_direction: 'down' }),
    ).rejects.toThrow('scroll_amount is required');
    await expect(
      toolNamed(tools, 'desktop_scroll_wheel').handler({
        scroll_direction: 'down',
        scroll_amount: 0,
      }),
    ).rejects.toThrow('scroll_amount must be a positive number of ticks');
    expect(driver.calls).toEqual([]);
  });
});

describe('the read-only pair', () => {
  it('zoom is auto-approved, carries no approval hook, and needs vision', () => {
    const { tools } = makeTools();
    const zoom = toolNamed(tools, 'desktop_zoom');
    expect(zoom.autoApprove).toBe(true);
    expect(zoom.approval).toBeUndefined();
    expect(zoom.requiresVision).toBeTypeOf('function');
    expect(zoom.requiresVision?.('text-model')).toContain('needs a vision model');
  });

  it('zoom refuses a region that is not four ordered finite numbers', async () => {
    const { tools, driver } = makeTools();
    await expect(
      toolNamed(tools, 'desktop_zoom').handler({ region: [10, 10, 5, 20], capture_id: 'c' }),
    ).rejects.toThrow('region must satisfy x1 > x0 and y1 > y0');
    await expect(
      toolNamed(tools, 'desktop_zoom').handler({ region: [1, 2, 3], capture_id: 'c' }),
    ).rejects.toThrow('region must be [x0, y0, x1, y1]');
    await expect(
      toolNamed(tools, 'desktop_zoom').handler({ region: [0, 0, 4, 4] }),
    ).rejects.toThrow('capture_id is required');
    expect(driver.calls).toEqual([]);
  });

  it('zoom returns image content and the saved path', async () => {
    const { tools, driver } = makeTools();
    const out = await toolNamed(tools, 'desktop_zoom').handler({
      region: [0, 0, 4, 4],
      capture_id: 'cap-7',
    });
    expect(resultText(out)).toContain('Zoom region (0,0)-(4,4) of capture cap-7');
    expect(resultText(out)).toContain('image 8×6 px');
    expect(resultText(out)).toContain('Saved to C:/fake/screenshots/zoom.png');
    if (typeof out !== 'string' && 'content' in out) {
      expect(out.content).toHaveLength(2);
      expect(out.content[1]).toMatchObject({ type: 'image_url' });
    }
    expect(driver.calls).toEqual(['zoom 0,0,4,4 cap-7']);
  });

  it('cursor position is auto-approved and reports the point', async () => {
    const { tools, driver } = makeTools();
    const tool = toolNamed(tools, 'desktop_cursor_position');
    expect(tool.autoApprove).toBe(true);
    expect(tool.approval).toBeUndefined();
    const out = await tool.handler({});
    expect(resultText(out)).toBe("Cursor at X=100, Y=200 in the last capture's image pixels.");
    expect(driver.calls).toEqual(['cursorPosition']);
  });
});

/** Runs `body` with `process.platform` forced to `value`, then restores the original. */
async function withPlatform(value: string, body: () => Promise<void>): Promise<void> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  if (!original?.configurable) throw new Error('process.platform cannot be stubbed');
  try {
    Object.defineProperty(process, 'platform', { ...original, value });
    await body();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

describe('the input tool set (R4)', () => {
  it('names exactly the tools that can hold something down', () => {
    for (const name of ANTHROPIC_TOOLS) {
      const readOnly = name === 'desktop_zoom' || name === 'desktop_cursor_position';
      expect(isDesktopInputTool(name), name).toBe(!readOnly);
    }
    // Phase 1 names still count: a `computer_use` chat can hold input too.
    for (const name of [
      'desktop_move_mouse',
      'desktop_click',
      'desktop_drag',
      'desktop_scroll',
      'desktop_type',
      'desktop_press',
    ]) {
      expect(isDesktopInputTool(name), name).toBe(true);
    }
    for (const name of [
      'desktop_capture',
      'desktop_windows',
      'desktop_focus_window',
      'read_file',
    ]) {
      expect(isDesktopInputTool(name), name).toBe(false);
    }
  });

  it('notes every held-input round and releases once at the end', async () => {
    await withPlatform('win32', async () => {
      h.releaseAll.mockClear();
      const ran: string[] = [];
      const inner = async (calls: ToolCall[]): Promise<{ mutatingSucceeded: boolean }> => {
        for (const call of calls) ran.push(call.function.name);
        return { mutatingSucceeded: false };
      };
      const guard = createDesktopInputGuard(inner, () => undefined);
      await guard.dispatch([toolCall('desktop_left_mouse_down')], []);
      await guard.dispatch([toolCall('desktop_key')], []);
      await guard.releaseAtTurnEnd();
      expect(ran).toEqual(['desktop_left_mouse_down', 'desktop_key']);
      expect(h.releaseAll).toHaveBeenCalledOnce();
    });
  });
});

describe('ModelTurn turn-end release (R4 wiring)', () => {
  async function runWiredTurn(
    names: string[],
    warnSink?: (key: string, message: string) => void,
  ): Promise<void> {
    h.dispatchCalls = names.map(toolCall);
    const lifecycle = new TurnLifecycle();
    const ctrl = new AbortController();
    const conv = {
      id: 'conv-release',
      title: 'Test chat',
      messages: [{ role: 'user', content: 'hold a key' }],
      createdAt: 0,
      updatedAt: 0,
      lastInputTokens: 10,
    } as ConversationRuntime;
    lifecycle.register(conv.id, ctrl);
    const config = testConfig({ models: [{ name: 'primary', gguf_path: '/p.gguf' }] });
    const toolDispatch = {} as ToolDispatch;
    toolDispatch.dispatch = async () => undefined;
    const ctx: ModelTurnContext = {
      getConfig: () => config,
      capabilities: async () => ({
        source: 'unknown',
        hasChatTemplate: null,
        likelySupportsTools: null,
        likelySupportsThinking: null,
        chatTemplate: null,
      }),
      toolRegistry: new ToolRegistry(),
      toolDispatch,
      failureTracker: new ToolFailureTracker(),
      lifecycle,
      emitAgentProgress: () => undefined,
      warnOnce: warnSink ?? (() => undefined),
    };
    await runModelTurn(ctx, {
      resolveBaseUrl: async () => 'http://127.0.0.1:0',
      conv,
      model: config.models[0],
      activeFile: undefined,
      ctrl,
      postC: () => undefined,
    });
  }

  it('releases the driver at turn end when the turn ran a desktop input tool', async () => {
    await withPlatform('win32', async () => {
      h.releaseAll.mockClear();
      await runWiredTurn(['desktop_left_mouse_down']);
      expect(h.releaseAll).toHaveBeenCalledOnce();
    });
  });

  it('never releases when the turn ran no desktop input tool', async () => {
    h.releaseAll.mockClear();
    await runWiredTurn(['read_file', 'desktop_capture', 'desktop_focus_window']);
    expect(h.releaseAll).not.toHaveBeenCalled();
  });

  it('never releases when the turn dispatched nothing', async () => {
    h.releaseAll.mockClear();
    await runWiredTurn([]);
    expect(h.releaseAll).not.toHaveBeenCalled();
  });

  it('never releases on a platform without the Win32 driver', async () => {
    h.releaseAll.mockClear();
    const desc = Object.getOwnPropertyDescriptor(process, 'platform');
    if (!desc) throw new Error('process.platform has no property descriptor');
    Object.defineProperty(process, 'platform', { ...desc, value: 'darwin' });
    try {
      await runWiredTurn(['desktop_key']);
    } finally {
      Object.defineProperty(process, 'platform', desc);
    }
    expect(h.releaseAll).not.toHaveBeenCalled();
  });

  it('reports a failed release once instead of throwing over the turn', async () => {
    await withPlatform('win32', async () => {
      h.releaseAll.mockClear().mockRejectedValueOnce(new Error('driver gone'));
      const warnings: Array<[string, string]> = [];
      await runWiredTurn(['desktop_press'], (key, message) => warnings.push([key, message]));
      expect(warnings).toHaveLength(1);
      expect(warnings[0][0]).toBe('desktop-release');
      expect(warnings[0][1]).toContain('driver gone');
    });
  });
});
