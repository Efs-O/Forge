/** Reads model arguments for desktop tools; missing values stay absent, unlike protocol readers that validate driver replies. */
import type { CoordSpace } from './coordinateTransform';

export const num = (args: Record<string, unknown>, key: string): number | undefined =>
  typeof args[key] === 'number' ? args[key] : undefined;

export const str = (args: Record<string, unknown>, key: string): string | undefined =>
  typeof args[key] === 'string' && args[key] !== '' ? args[key] : undefined;

/**
 * The coordinate space a call names. Absent stays `undefined` so the caller
 * applies its own default; a value that is neither enum member is refused by
 * name instead of silently becoming the default the driver would have chosen.
 */
export const coordSpace = (
  args: Record<string, unknown>,
  toolName: string,
): CoordSpace | undefined => {
  const v = args.coord_space;
  if (v === undefined) return undefined;
  if (v === 'norm_1000') return 'norm_1000';
  if (v === 'image_px') return 'image_px';
  throw new Error(
    `${toolName}: coord_space must be "image_px" or "norm_1000" (got ${JSON.stringify(v)}).`,
  );
};

/**
 * The HWND a focus call names. `desktop_windows` prints ids unquoted, so the
 * model sends a number as often as a string; both name the same window, and the
 * driver takes the HWND as a decimal string.
 */
export function windowIdArg(args: Record<string, unknown>): string | undefined {
  const v = args['window_id'];
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return typeof v === 'string' && v !== '' ? v : undefined;
}

/**
 * Read one coordinate action's point, capture and space, and refuse the call
 * when the model has no pixels to look at: every coordinate tool takes its point
 * from a `desktop_capture`, so on a non-vision model the model is guessing at
 * where to click. One guard for all of them, naming the tool that asked.
 */
export function pointArgs(
  args: Record<string, unknown>,
  toolName: string,
  isVisionModel: boolean | undefined,
): { x: number; y: number; capId: string; space: CoordSpace } {
  if (isVisionModel === false)
    throw new Error(
      `${toolName} requires a vision model because its capture_id comes from desktop_capture.`,
    );
  return {
    x: num(args, 'x') ?? NaN,
    y: num(args, 'y') ?? NaN,
    capId: str(args, 'capture_id') ?? '',
    space: coordSpace(args, toolName) ?? 'image_px',
  };
}

/**
 * The two parameters every coordinate action takes, spelled once so the family
 * cannot describe the same value two ways — the same pattern as `cwdParameter`
 * in `gitReadTools.ts`. Spread into each tool's `properties`.
 */
export const captureTargetProperties = {
  capture_id: {
    type: 'string',
    description:
      'The capture_id desktop_capture printed. It binds this action to the capture you approved.',
  },
  coord_space: {
    type: 'string',
    enum: ['image_px', 'norm_1000'],
    description:
      'How to read the coordinates: image_px (default) means pixel positions in the captured image; norm_1000 means 0-1000 scaled across the whole capture.',
  },
};

/** A point in a capture: the two pixels, read off the image, plus the capture they came from. */
export const capturePointProperties = {
  x: {
    type: 'number',
    description: 'X position of the spot inside the capture, read off the desktop_capture image.',
  },
  y: {
    type: 'number',
    description: 'Y position of the spot inside the capture, read off the desktop_capture image.',
  },
  ...captureTargetProperties,
};
