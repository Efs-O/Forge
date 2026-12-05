/** The browser action tools that only look at a tab: `browser_screenshot` and `browser_inspect`. */
import type { ContentPart } from '../../llm/types';
import type { MultimodalToolResult, RegisteredTool } from '../ToolRegistry';
import { saveScreenshot } from '../screenshots';
import { DEFAULT_INSPECT_MAX, MAX_INSPECT_ELEMENTS } from './browserInspect';
import { tabLabel, visionRefusal, type BrowserToolContext } from './browserToolHelpers';

/** `browser_screenshot`: capture one tab as an image and return it inline, with the coordinate space the next action must use. */
export function makeBrowserScreenshotTool(ctx: BrowserToolContext): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'browser_screenshot',
        description:
          'Capture the active (or named) tab as an image and return it inline to you. ' +
          'Needs a vision model; on a text-only model use render_html_to_image console output instead. ' +
          'full_page=true captures the whole scrollable page. Returns the image plus the ' +
          'saved path, actual dimensions, and the coordinate space.',
        parameters: {
          type: 'object',
          properties: {
            tab_id: { type: 'string', description: 'Optional tab id (default: active tab).' },
            full_page: {
              type: 'boolean',
              description: 'Capture the full page, not just the viewport.',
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
    requiresVision: (name) => visionRefusal(name),
    handler: async (args, toolCtx): Promise<MultimodalToolResult> => {
      const tabId = ctx.str(args, 'tab_id');
      const fullPage = args.full_page === true;
      const shot = await ctx.mgr.screenshot(tabId, fullPage);
      const tabs = await ctx.mgr.tabs();
      const active = tabs.find((t) => t.active) ?? tabs[0];
      // The tab can close between the capture and this listing, which leaves
      // nothing to name. The image is still real, so name whose tab it was.
      const where = active ? `tab ${tabLabel(active)}` : 'the closed tab';
      const saved = await saveScreenshot(toolCtx?.conversationId, shot.png);
      const coordNote = fullPage
        ? 'coord_space=image_px (FULL PAGE — x,y coordinate actions use viewport space, not this image; use a viewport screenshot or scroll for x,y)'
        : 'coord_space=image_px (x,y in this image match the viewport)';
      const text =
        `Screenshot of ${where}, ${shot.width}×${shot.height} px, ` +
        `${coordNote}. Saved to ${saved}.`;
      const content: ContentPart[] = [
        { type: 'text', text },
        {
          type: 'image_url',
          image_url: { url: `data:image/png;base64,${shot.png.toString('base64')}` },
        },
      ];
      return { text, content };
    },
  };
}

/** `browser_inspect`: the numbered list of interactive elements an index action can name. */
export function makeBrowserInspectTool(ctx: BrowserToolContext): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'browser_inspect',
        description:
          'List the interactive elements (links, buttons, inputs, …) on the active/named ' +
          'tab as a numbered list with {index, role, text, selector, bbox}. Use the index or ' +
          'selector in browser_click / browser_type / browser_hover. The list is a snapshot of ' +
          'this tab: an index is valid for the NEXT action on these elements, and a stale, ' +
          'changed, hidden, or disabled one is refused with an instruction to inspect again.',
        parameters: {
          type: 'object',
          properties: {
            tab_id: { type: 'string', description: 'Optional tab id (default: active tab).' },
            max: {
              type: 'integer',
              minimum: 1,
              maximum: MAX_INSPECT_ELEMENTS,
              description: `Maximum elements to list (default ${DEFAULT_INSPECT_MAX}; range 1-${MAX_INSPECT_ELEMENTS}). Omit it to use the default.`,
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
      // Validation refuses explicit out-of-range limits; omission alone uses
      // the default in clampInspectMax.
      const els = await ctx.mgr.inspect(ctx.str(args, 'tab_id'), args.max);
      if (els.length === 0) return 'No interactive elements found on this page.';
      return els
        .map(
          (e) =>
            `[${e.index}] ${e.role} "${e.text}" — ${e.selector} ` +
            `(${Math.round(e.bbox.x)},${Math.round(e.bbox.y)} ${Math.round(e.bbox.width)}×${Math.round(e.bbox.height)})`,
        )
        .join('\n');
    },
  };
}
