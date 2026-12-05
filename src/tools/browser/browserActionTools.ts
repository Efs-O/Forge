/**
 * The browser interaction tools (plan §4.2): screenshot, inspect, click, type,
 * press, scroll, hover, drag. They share the `BrowserToolContext` built by
 * `makeBrowserTools`; the screenshot tool is the only `requiresVision` one in
 * the family (B8 single source).
 *
 * One function per tool, in the two files that name what the tools act on —
 * `browserActionReadTools.ts` looks at a tab, `browserActionInputTools.ts`
 * changes one — and this factory only assembles the list, in the order the
 * family is registered. The parameter schemas the tools repeat live in
 * `browserActionParameters.ts` so both files read them from one place.
 */
import type { RegisteredTool } from '../ToolRegistry';
import {
  makeBrowserClickTool,
  makeBrowserDragTool,
  makeBrowserHoverTool,
  makeBrowserPressTool,
  makeBrowserScrollTool,
  makeBrowserTypeTool,
} from './browserActionInputTools';
import { makeBrowserInspectTool, makeBrowserScreenshotTool } from './browserActionReadTools';
import type { BrowserToolContext } from './browserToolHelpers';

export function makeBrowserActionTools(ctx: BrowserToolContext): RegisteredTool[] {
  return [
    makeBrowserScreenshotTool(ctx),
    makeBrowserInspectTool(ctx),
    makeBrowserClickTool(ctx),
    makeBrowserTypeTool(ctx),
    makeBrowserPressTool(ctx),
    makeBrowserScrollTool(ctx),
    makeBrowserHoverTool(ctx),
    makeBrowserDragTool(ctx),
  ];
}
