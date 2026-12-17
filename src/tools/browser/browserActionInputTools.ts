/** The browser action tools that change a tab: `browser_click`, `browser_type`, `browser_press`, `browser_scroll`, `browser_hover`, `browser_drag`. */
import type { RegisteredTool } from '../ToolRegistry';
import { isJsonObject } from '../../util/jsonInput';
import {
  consequentialParameter,
  inspectIndexParameter,
  tabIdParameter,
  viewportXParameter,
  viewportYParameter,
} from './browserActionParameters';
import { type BrowserToolContext } from './browserToolHelpers';

const num = (args: Record<string, unknown>, key: string): number | undefined =>
  typeof args[key] === 'number' ? args[key] : undefined;

/**
 * The `into_view` element a `browser_scroll` call names: exactly one of a CSS
 * selector or a `browser_inspect` index. The shapes that could silently pick a
 * different element — both, neither, a non-string selector, a non-numeric
 * index, an extra key — are refused instead of guessed.
 */
function readIntoViewTarget(reference: unknown): { selector?: string; index?: number } {
  if (!isJsonObject(reference))
    throw new Error(
      'browser_scroll: into_view must be an object with exactly one of selector or index.',
    );
  const hasSelector = Object.hasOwn(reference, 'selector');
  const hasIndex = Object.hasOwn(reference, 'index');
  if (hasSelector === hasIndex)
    throw new Error('browser_scroll: into_view must include exactly one of selector or index.');
  const extraKey = Object.keys(reference).find((key) => key !== 'selector' && key !== 'index');
  if (extraKey !== undefined)
    throw new Error(
      `browser_scroll: into_view accepts only selector or index (got "${extraKey}").`,
    );
  const selector = hasSelector ? reference.selector : undefined;
  const index = hasIndex ? reference.index : undefined;
  if (
    (selector !== undefined && (typeof selector !== 'string' || selector.length === 0)) ||
    (index !== undefined && typeof index !== 'number')
  )
    throw new Error(
      'browser_scroll: into_view selector must be a string or index must be a number.',
    );
  const target: { selector?: string; index?: number } = {};
  if (typeof selector === 'string') target.selector = selector;
  if (typeof index === 'number') target.index = index;
  return target;
}

/** `browser_click`: act on an element by selector, by inspect index, or at a viewport point. */
export function makeBrowserClickTool(ctx: BrowserToolContext): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'browser_click',
        description:
          'Click on the active/named tab by selector, by inspect index, or by viewport x,y. ' +
          'An index acts on the exact element browser_inspect listed, and is refused if that ' +
          'element is gone, hidden, or changed. An x,y outside the viewport is refused rather ' +
          'than silently dropped. ' +
          'Set consequential=true if the click submits a form, makes a purchase, sends a ' +
          'message, or deletes data.',
        parameters: {
          type: 'object',
          properties: {
            tab_id: tabIdParameter,
            selector: { type: 'string', description: 'CSS selector of the element to click.' },
            index: inspectIndexParameter,
            x: viewportXParameter,
            y: viewportYParameter,
            consequential: consequentialParameter,
          },
          additionalProperties: false,
        },
      },
    },
    permission: 'browser',
    /** A browser result is a page: its text, image and element names come from a
     *  site this chat did not choose, so the chat's next egress costs an approval
     *  (`exfilTaint.ts` marks the chat from this declaration). */
    untrustedResult: true,
    autoApprove: true,
    approval: ctx.inputApproval('browser_click'),
    handler: async (args) => {
      ctx.markTargetOrigin(args);
      const result = await ctx.mgr.click(ctx.str(args, 'tab_id'), {
        selector: ctx.str(args, 'selector'),
        index: num(args, 'index'),
        x: num(args, 'x'),
        y: num(args, 'y'),
      });
      return result;
    },
  };
}

/** `browser_type`: type text into an element by selector or inspect index. */
export function makeBrowserTypeTool(ctx: BrowserToolContext): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'browser_type',
        description:
          'Type text into an element on the active/named tab by selector or inspect index. ' +
          'Set consequential=true if it submits a form, sends a message, or deletes data.',
        parameters: {
          type: 'object',
          properties: {
            tab_id: tabIdParameter,
            selector: {
              type: 'string',
              description: 'CSS selector of the element to type into.',
            },
            index: inspectIndexParameter,
            text: { type: 'string', description: 'The text to type.' },
            consequential: consequentialParameter,
          },
          required: ['text'],
          additionalProperties: false,
        },
      },
    },
    permission: 'browser',
    /** A browser result is a page: its text, image and element names come from a
     *  site this chat did not choose, so the chat's next egress costs an approval
     *  (`exfilTaint.ts` marks the chat from this declaration). */
    untrustedResult: true,
    autoApprove: true,
    approval: ctx.inputApproval('browser_type'),
    handler: async (args) => {
      const text = typeof args.text === 'string' ? args.text : '';
      ctx.markTargetOrigin(args);
      const result = await ctx.mgr.type(
        ctx.str(args, 'tab_id'),
        { selector: ctx.str(args, 'selector'), index: num(args, 'index') },
        text,
      );
      return result;
    },
  };
}

/** `browser_press`: send one key or chord to the page, or to a field named by selector. */
export function makeBrowserPressTool(ctx: BrowserToolContext): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'browser_press',
        description:
          'Press a key (e.g. "Enter", "Tab", "a", "Control+A") on the active/named tab, ' +
          'optionally scoped to a selector. Set consequential=true if it submits a form or ' +
          'sends a message.',
        parameters: {
          type: 'object',
          properties: {
            tab_id: tabIdParameter,
            key: { type: 'string', description: 'Key or chord to press.' },
            selector: {
              type: 'string',
              description:
                'CSS selector of the field to send the key to; omit to send it to the page.',
            },
            consequential: consequentialParameter,
          },
          required: ['key'],
          additionalProperties: false,
        },
      },
    },
    permission: 'browser',
    /** A browser result is a page: its text, image and element names come from a
     *  site this chat did not choose, so the chat's next egress costs an approval
     *  (`exfilTaint.ts` marks the chat from this declaration). */
    untrustedResult: true,
    autoApprove: true,
    approval: ctx.inputApproval('browser_press'),
    handler: async (args) => {
      const key = ctx.str(args, 'key');
      if (!key) throw new Error('browser_press: key is required');
      ctx.markTargetOrigin(args);
      const result = await ctx.mgr.press(ctx.str(args, 'tab_id'), key, ctx.str(args, 'selector'));
      return result;
    },
  };
}

/** `browser_scroll`: scroll a tab or a scrollable element, or bring one element into view. */
export function makeBrowserScrollTool(ctx: BrowserToolContext): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'browser_scroll',
        description:
          'Scroll the active/named tab by (delta_x, delta_y) at a viewport point, or scroll ' +
          'a specific selector. Use into_view with a selector or browser_inspect index to ' +
          'bring an element into view without choosing a scroll distance.',
        parameters: {
          type: 'object',
          properties: {
            tab_id: tabIdParameter,
            selector: {
              type: 'string',
              description: 'CSS selector of the element to scroll inside; omit to scroll the page.',
            },
            into_view: {
              type: 'object',
              description: 'Element reference: provide exactly one of selector or index.',
              properties: {
                selector: {
                  type: 'string',
                  description: 'CSS selector of the element to bring into view.',
                },
                index: {
                  type: 'number',
                  description:
                    'The [n] number browser_inspect printed for the element to bring into view.',
                },
              },
              additionalProperties: false,
            },
            x: viewportXParameter,
            y: viewportYParameter,
            delta_x: {
              type: 'number',
              description: 'How far to scroll sideways in pixels: positive right, negative left.',
            },
            delta_y: {
              type: 'number',
              description: 'How far to scroll in pixels: positive down, negative up.',
            },
          },
          additionalProperties: false,
        },
      },
    },
    permission: 'browser',
    /** A browser result is a page: its text, image and element names come from a
     *  site this chat did not choose, so the chat's next egress costs an approval
     *  (`exfilTaint.ts` marks the chat from this declaration). */
    untrustedResult: true,
    autoApprove: true,
    handler: async (args) => {
      if (args.into_view !== undefined) {
        if (args.delta_x !== undefined || args.delta_y !== undefined) {
          throw new Error('browser_scroll: into_view cannot be combined with delta_x or delta_y.');
        }
        return ctx.mgr.scrollIntoView(ctx.str(args, 'tab_id'), readIntoViewTarget(args.into_view));
      }
      const result = await ctx.mgr.scroll(
        ctx.str(args, 'tab_id'),
        { selector: ctx.str(args, 'selector'), x: num(args, 'x'), y: num(args, 'y') },
        num(args, 'delta_x') ?? 0,
        num(args, 'delta_y') ?? 0,
      );
      return result;
    },
  };
}

/** `browser_hover`: put the mouse over an element without clicking it. */
export function makeBrowserHoverTool(ctx: BrowserToolContext): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'browser_hover',
        description:
          'Hover over an element on the active/named tab by selector, inspect index, or ' +
          'viewport x,y.',
        parameters: {
          type: 'object',
          properties: {
            tab_id: tabIdParameter,
            selector: {
              type: 'string',
              description: 'CSS selector of the element to hover over.',
            },
            index: inspectIndexParameter,
            x: viewportXParameter,
            y: viewportYParameter,
          },
          additionalProperties: false,
        },
      },
    },
    permission: 'browser',
    /** A browser result is a page: its text, image and element names come from a
     *  site this chat did not choose, so the chat's next egress costs an approval
     *  (`exfilTaint.ts` marks the chat from this declaration). */
    untrustedResult: true,
    autoApprove: true,
    handler: async (args) => {
      const result = await ctx.mgr.hover(ctx.str(args, 'tab_id'), {
        selector: ctx.str(args, 'selector'),
        index: num(args, 'index'),
        x: num(args, 'x'),
        y: num(args, 'y'),
      });
      return result;
    },
  };
}

/** `browser_drag`: drag between two viewport points on one tab. */
export function makeBrowserDragTool(ctx: BrowserToolContext): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'browser_drag',
        description:
          'Drag from (from_x, from_y) to (to_x, to_y) in viewport pixels on the active/named tab.',
        parameters: {
          type: 'object',
          properties: {
            tab_id: tabIdParameter,
            from_x: {
              type: 'number',
              description: 'Pixel x where the drag starts, read off a viewport screenshot.',
            },
            from_y: {
              type: 'number',
              description: 'Pixel y where the drag starts, read off a viewport screenshot.',
            },
            to_x: {
              type: 'number',
              description: 'Pixel x where the drag ends, read off a viewport screenshot.',
            },
            to_y: {
              type: 'number',
              description: 'Pixel y where the drag ends, read off a viewport screenshot.',
            },
          },
          required: ['from_x', 'from_y', 'to_x', 'to_y'],
          additionalProperties: false,
        },
      },
    },
    permission: 'browser',
    /** A browser result is a page: its text, image and element names come from a
     *  site this chat did not choose, so the chat's next egress costs an approval
     *  (`exfilTaint.ts` marks the chat from this declaration). */
    untrustedResult: true,
    autoApprove: true,
    handler: async (args) => {
      const req = (k: string): number => {
        const v = args[k];
        if (typeof v !== 'number') throw new Error(`browser_drag: ${k} is required`);
        return v;
      };
      const result = await ctx.mgr.drag(
        ctx.str(args, 'tab_id'),
        { x: req('from_x'), y: req('from_y') },
        { x: req('to_x'), y: req('to_y') },
      );
      return result;
    },
  };
}
