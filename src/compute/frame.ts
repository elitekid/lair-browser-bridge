/** Screencast / screenshot sizing (PROTOCOL 2.5, 2.6). */

import { LIMITS } from "../protocol";

export type FrameParams = { quality: number; maxWidth: number; maxHeight: number };

/** Decoded byte size of a base64 string of the given length/padding count. */
export function base64Bytes(b64: string): number {
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length - padding) * 3 / 4);
}

/**
 * Called with each frame's decoded size. If bytes > limit: lower quality by LIMITS.frameQualityStep down to
 * LIMITS.frameQualityMin; once at the minimum, scale maxWidth/maxHeight by LIMITS.frameScaleStep (rounded, never below
 * LIMITS.frameMinWidth x frameMinHeight, never above the current max). Returns the new params, or null when unchanged.
 */
export function adjustForFrameBytes(cur: FrameParams, bytes: number, limit: number = LIMITS.frameMaxBytes): FrameParams | null {
  if (bytes <= limit) return null;
  if (cur.quality > LIMITS.frameQualityMin) {
    return { ...cur, quality: Math.max(LIMITS.frameQualityMin, cur.quality - LIMITS.frameQualityStep) };
  }

  const shrink = (v: number, min: number) => Math.min(v, Math.max(min, Math.round(v * LIMITS.frameScaleStep)));
  const maxWidth = shrink(cur.maxWidth, LIMITS.frameMinWidth);
  const maxHeight = shrink(cur.maxHeight, LIMITS.frameMinHeight);
  if (maxWidth === cur.maxWidth && maxHeight === cur.maxHeight) return null;
  return { ...cur, maxWidth, maxHeight };
}

/** Scale (≤ 1) to fit a capture of cssWidth into maxWidth. */
export function fitScale(cssWidth: number, maxWidth: number): number {
  return cssWidth > 0 ? Math.min(1, maxWidth / cssWidth) : 1;
}

/**
 * Page.captureScreenshot params for page.screenshot and the screencast screenshot fallback.
 * viewport = visible area in document CSS px (x/y = visual viewport pageX/pageY), content = full content size (CSS px, for fullPage).
 * Returns { params, width, height } where width/height are the output image pixel size.
 * - format jpeg → include quality; png → no quality.
 * - Not fullPage: clip {x: viewport.x, y: viewport.y, width, height, scale}. fullPage: clip from 0,0 with content size and
 *   captureBeyondViewport:true. fit = min(fitScale(width, maxWidth), fitScale(height, maxHeight)) when maxHeight is given.
 * - deviceScale = device pixels per CSS px (Chrome multiplies the clip by it). clip.scale = fit / deviceScale, so the image is
 *   in CSS px (width * fit) on every screen and never wider than maxWidth on high-DPI displays.
 */
export function screenshotPlan(input: {
  format: "jpeg" | "png";
  quality: number;
  fullPage: boolean;
  maxWidth: number;
  maxHeight?: number;
  viewport: { x: number; y: number; width: number; height: number };
  content: { width: number; height: number };
  deviceScale: number;
}): { params: Record<string, unknown>; width: number; height: number } {
  const { format, fullPage, viewport, content, quality, maxWidth, maxHeight } = input;
  const { width, height } = fullPage ? content : viewport;
  const x = fullPage ? 0 : viewport.x;
  const y = fullPage ? 0 : viewport.y;
  const scale = Math.min(fitScale(width, maxWidth), maxHeight === undefined ? 1 : fitScale(height, maxHeight));
  const deviceScale = input.deviceScale > 0 ? input.deviceScale : 1;
  return {
    params: {
      format,
      fromSurface: true,
      clip: { x, y, width, height, scale: scale / deviceScale },
      ...(format === "jpeg" && { quality }),
      ...(fullPage && { captureBeyondViewport: true }),
    },
    width: Math.round(width * scale),
    height: Math.round(height * scale),
  };
}
