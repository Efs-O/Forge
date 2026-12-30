/**
 * Anthropic-shaped read-only desktop actions (rev 2 §R7): `desktop_zoom` and
 * `desktop_cursor_position`. Neither writes, so neither asks — and the region
 * zoom is refused on a text-only model, because its coordinates are read off a
 * `desktop_capture` image the model could not have seen.
 */
import type { ContentPart } from '../../llm/types';
import type { MultimodalToolResult, RegisteredTool } from '../ToolRegistry';
import { saveScreenshot } from '../screenshots';
import { isWindowsDesktop } from './DesktopDriver';
import { str } from './desktopToolArgs';
import type { AnthropicDesktopDriver } from './desktopAnthropicTools';

/** The refusal a non-vision model gets for a tool whose pixels came from a capture. */
function visionRefusal(toolName: string, modelName: string): string {
  return (
    `Error: ${toolName} needs a vision model; the active model "${modelName}" is not configured ` +
    'for vision (llama.cpp: set mmproj_path; other providers: declare the vision capability). ' +
    'Ask the user to switch to a vision-capable model before inspecting desktop captures.'
  );
}

/**
 * One `[x0, y0, x1, y1]` region, refused by name when it is not four finite
 * numbers with a positive width and height. The driver re-checks the same
 * bounds, so a bad region never reaches PowerShell as a zero-size crop.
 */
function parseRegion(value: unknown, toolName: string): [number, number, number, number] {
  if (!Array.isArray(value) || value.length !== 4)
    throw new Error(`${toolName}: region must be [x0, y0, x1, y1] (got ${JSON.stringify(value)})`);
  const [x0, y0, x1, y1] = value;
  if (
    typeof x0 !== 'number' ||
    typeof y0 !== 'number' ||
    typeof x1 !== 'number' ||
    typeof y1 !== 'number' ||
    !Number.isFinite(x0) ||
    !Number.isFinite(y0) ||
    !Number.isFinite(x1) ||
    !Number.isFinite(y1)
  )
    throw new Error(
      `${toolName}: region must be [x0, y0, x1, y1] of finite numbers (got ${JSON.stringify(value)})`,
    );
  if (!(x1 > x0 && y1 > y0))
    throw new Error(
      `${toolName}: region must satisfy x1 > x0 and y1 > y0 (got ${x0},${y0},${x1},${y1})`,
    );
  return [x0, y0, x1, y1];
}

/** `desktop_zoom`: an image of a region of the last capture at higher detail, cropped before any downscale. */
function makeDesktopZoomTool(o: { driver: AnthropicDesktopDriver }): RegisteredTool {
  const name = 'desktop_zoom';
  return {
    definition: {
      type: 'function',
      function: {
        name,
        description:
          'Return an image of the region [x0, y0, x1, y1] of a desktop_capture at higher detail. ' +
          "Coordinates stay in the full capture's image pixels, so the region is read off the " +
          'image you already have. Read-only: it never moves the cursor or presses a key, and a ' +
          'monitor capture works too.',
        parameters: {
          type: 'object',
          properties: {
            region: {
              type: 'array',
              items: { type: 'number' },
              description:
                "[x0, y0, x1, y1] in the capture's image pixels, with x1 > x0 and y1 > y0.",
            },
            capture_id: {
              type: 'string',
              description:
                "The capture_id desktop_capture printed. The region is read in that capture's space.",
            },
          },
          required: ['region', 'capture_id'],
          additionalProperties: false,
        },
      },
    },
    permission: 'desktop',
    autoApprove: true,
    advertise: isWindowsDesktop,
    requiresVision: (modelName) => visionRefusal(name, modelName),
    handler: async (args, toolCtx): Promise<MultimodalToolResult> => {
      const region = parseRegion(args.region, name);
      const capId = str(args, 'capture_id');
      if (capId === undefined) throw new Error(`${name}: capture_id is required`);
      const [x0, y0, x1, y1] = region;
      const result = await o.driver.zoom(region, capId);
      const saved = await saveScreenshot(toolCtx?.conversationId, result.png);
      const text =
        `Zoom region (${x0},${y0})-(${x1},${y1}) of capture ${capId}: image ${result.width}×` +
        `${result.height} px, captured region ${result.captureWidth}×${result.captureHeight} ` +
        `physical px, dpi_scale=${result.dpiScale}, origin=(${result.origin.x},${result.origin.y}). ` +
        `Saved to ${saved}.`;
      const content: ContentPart[] = [
        { type: 'text', text },
        {
          type: 'image_url',
          image_url: { url: `data:image/png;base64,${result.png.toString('base64')}` },
        },
      ];
      return { text, content };
    },
  };
}

/** `desktop_cursor_position`: where the cursor is, in the last capture's image pixels. */
function makeDesktopCursorPositionTool(o: { driver: AnthropicDesktopDriver }): RegisteredTool {
  const name = 'desktop_cursor_position';
  return {
    definition: {
      type: 'function',
      function: {
        name,
        description:
          "Report the cursor position as X=<x>, Y=<y> in the last capture's image pixels. " +
          'Read-only. Call desktop_capture first: without a capture there is no space to report ' +
          'the position in.',
        parameters: {
          type: 'object',
          properties: {},
          required: [],
          additionalProperties: false,
        },
      },
    },
    permission: 'desktop',
    autoApprove: true,
    advertise: isWindowsDesktop,
    handler: async () => {
      const position = await o.driver.cursorPosition();
      return `Cursor at X=${position.x}, Y=${position.y} in the last capture's image pixels.`;
    },
  };
}

/** The read-only family; neither tool needs an approval entry, so no approvals are passed. */
export function makeDesktopAnthropicScreenTools(o: {
  driver: AnthropicDesktopDriver;
}): RegisteredTool[] {
  return [
    makeDesktopZoomTool({ driver: o.driver }),
    makeDesktopCursorPositionTool({ driver: o.driver }),
  ];
}
