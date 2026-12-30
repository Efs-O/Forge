/** Converts `image_px` or `norm_1000` coordinates to physical pixels: `image × (capture size / image size) + capture origin`. DPI is informational because captured coordinates already use physical pixels. */

export type CoordSpace = 'image_px' | 'norm_1000';

export interface DesktopRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The pixel space a capture binds (B2) and a coordinate action references. */
export interface CaptureFrame {
  /** The capture's actual width in physical pixels. */
  captureWidth: number;
  /** The capture's actual height in physical pixels. */
  captureHeight: number;
  /** The returned image's width (after any downscale). */
  imageWidth: number;
  /** The returned image's height (after any downscale). */
  imageHeight: number;
  /** Physical-pixel origin of the captured region (its top-left on the desktop). */
  originX: number;
  /** Physical-pixel origin y. */
  originY: number;
}

export interface PhysicalPoint {
  x: number;
  y: number;
}

/**
 * Map a model coordinate (in `coordSpace`) to a physical desktop pixel.
 * Throws on a malformed frame (zero image size) so a bad capture cannot
 * silently map every click to the origin.
 */
export function toPhysical(
  frame: CaptureFrame,
  coordSpace: CoordSpace,
  cx: number,
  cy: number,
): PhysicalPoint {
  if (frame.imageWidth <= 0 || frame.imageHeight <= 0) {
    throw new Error('coordinate transform: image dimensions must be positive');
  }
  if (frame.captureWidth <= 0 || frame.captureHeight <= 0) {
    throw new Error('coordinate transform: capture dimensions must be positive');
  }
  let imageX: number;
  let imageY: number;
  if (coordSpace === 'norm_1000') {
    imageX = (cx / 1000) * frame.imageWidth;
    imageY = (cy / 1000) * frame.imageHeight;
  } else {
    imageX = cx;
    imageY = cy;
  }
  return {
    x: imageX * (frame.captureWidth / frame.imageWidth) + frame.originX,
    y: imageY * (frame.captureHeight / frame.imageHeight) + frame.originY,
  };
}

/**
 * The inverse of `toPhysical` (plan R7): map a physical desktop pixel back to
 * the model's `coordSpace` for that capture frame. Used by `cursor_position`,
 * which reads the cursor in physical pixels and must report it in the capture's
 * space. Throws on a malformed frame, exactly like `toPhysical`.
 */
export function fromPhysical(
  frame: CaptureFrame,
  coordSpace: CoordSpace,
  px: number,
  py: number,
): PhysicalPoint {
  if (frame.imageWidth <= 0 || frame.imageHeight <= 0) {
    throw new Error('coordinate transform: image dimensions must be positive');
  }
  if (frame.captureWidth <= 0 || frame.captureHeight <= 0) {
    throw new Error('coordinate transform: capture dimensions must be positive');
  }
  const imageX = (px - frame.originX) * (frame.imageWidth / frame.captureWidth);
  const imageY = (py - frame.originY) * (frame.imageHeight / frame.captureHeight);
  if (coordSpace === 'norm_1000') {
    return { x: (imageX / frame.imageWidth) * 1000, y: (imageY / frame.imageHeight) * 1000 };
  }
  return { x: imageX, y: imageY };
}

/** True when the physical point is inside the rect (left/top inclusive, right/bottom exclusive). */
export function inRect(rect: DesktopRect, x: number, y: number): boolean {
  return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
}
