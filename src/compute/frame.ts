/** Screencast / screenshot sizing (PROTOCOL 2.5, 2.6). */

import { LIMITS, type ScreencastMeta } from "../protocol";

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
 * Returns { params, width, height } where width/height are the expected output image size in CSS px (width * fit).
 * - format jpeg → include quality; png → no quality.
 * - Not fullPage: no clip. Any clip makes Chrome emulate a viewport for the capture, and a clip.scale below 1 painted the
 *   page shrunk into the top-left corner for a frame, in the tab and in the screencast (2026-12-19). The image comes in
 *   device px; the caller measures it and scales it with shotResize.
 * - fullPage: clip from 0,0 with content size and captureBeyondViewport:true (a full-page shot cannot avoid emulation).
 *   fit = min(fitScale(width, maxWidth), fitScale(height, maxHeight)) when maxHeight is given.
 *   deviceScale = device pixels per CSS px (Chrome multiplies the clip by it). clip.scale = fit / deviceScale.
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
  const scale = Math.min(fitScale(width, maxWidth), maxHeight === undefined ? 1 : fitScale(height, maxHeight));
  const deviceScale = input.deviceScale > 0 ? input.deviceScale : 1;
  return {
    params: {
      format,
      fromSurface: true,
      ...(fullPage && { clip: { x: 0, y: 0, width, height, scale: scale / deviceScale }, captureBeyondViewport: true }),
      ...(format === "jpeg" && { quality }),
    },
    width: Math.round(width * scale),
    height: Math.round(height * scale),
  };
}

/**
 * Output size for a viewport shot taken without a clip (screenshotPlan). width/height = the decoded image in device px,
 * deviceScale = device px per CSS px. The output is in CSS px (width / deviceScale), shrunk to fit maxWidth and maxHeight
 * (when given), never enlarged. resize is false when that equals the image, so the caller keeps the bytes as they are.
 */
export function shotResize(input: { width: number; height: number; deviceScale: number; maxWidth: number; maxHeight?: number }):
  { width: number; height: number; resize: boolean } {
  const deviceScale = input.deviceScale > 0 ? input.deviceScale : 1;
  const cssWidth = input.width / deviceScale;
  const cssHeight = input.height / deviceScale;
  const fit = Math.min(fitScale(cssWidth, input.maxWidth), input.maxHeight === undefined ? 1 : fitScale(cssHeight, input.maxHeight));
  const width = Math.max(1, Math.min(input.width, Math.round(cssWidth * fit)));
  const height = Math.max(1, Math.min(input.height, Math.round(cssHeight * fit)));
  return { width, height, resize: width !== input.width || height !== input.height };
}

/**
 * PROTOCOL 2.6 meta is in CSS px. Page.screencastFrame gives the view size and offsetTop in DIP, which the
 * browser's zoom (chrome.tabs zoom factor, not pageScaleFactor) makes larger than the page's CSS px.
 */
export function zoomedMeta(meta: ScreencastMeta, zoom: number): ScreencastMeta {
  if (!(zoom > 0) || zoom === 1) return meta;
  return { ...meta, deviceWidth: meta.deviceWidth / zoom, deviceHeight: meta.deviceHeight / zoom, offsetTop: meta.offsetTop / zoom };
}
