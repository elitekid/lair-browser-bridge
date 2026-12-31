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

/** Page.captureScreenshot params without a clip: what the tab shows, as it is (PROTOCOL 2.5). Only jpeg takes a quality. */
export function screenshotParams(format: "jpeg" | "png", quality: number): Record<string, unknown> {
  return { format, fromSurface: true, ...(format === "jpeg" && { quality }) };
}

export type ShotTile = {
  /** Page.captureScreenshot clip, in DIP (CSS px x browser zoom). */
  clip: { x: number; y: number; width: number; height: number; scale: 1 };
  /** Where the captured image goes in the output image, in output px. */
  dest: { x: number; y: number; width: number; height: number };
};

/**
 * The pieces of a full-page shot (PROTOCOL 2.5). content = full content size in CSS px, deviceScale = device px per CSS px
 * (browser zoom included), zoom = browser zoom. width/height = output size: CSS px, shrunk to fit maxWidth, maxSide and
 * maxPixels, never enlarged. Each tile is at most tileMaxPx device px wide and high. clip.scale stays 1: below 1 Chrome
 * shows the page shrunk into the top-left corner while it captures.
 */
export function fullPagePlan(input: {
  content: { width: number; height: number };
  deviceScale: number;
  zoom: number;
  maxWidth: number;
  tileMaxPx?: number;
  maxSide?: number;
  maxPixels?: number;
}): { width: number; height: number; tiles: ShotTile[] } {
  const { content, maxWidth, tileMaxPx = LIMITS.shotTileMaxPx, maxSide = LIMITS.shotMaxSide, maxPixels = LIMITS.shotMaxPixels } = input;
  const deviceScale = input.deviceScale > 0 ? input.deviceScale : 1;
  const zoom = input.zoom > 0 ? input.zoom : 1;
  const fit = Math.min(fitScale(content.width, maxWidth), fitScale(content.width, maxSide), fitScale(content.height, maxSide),
    fitScale(Math.sqrt(content.width * content.height), Math.sqrt(maxPixels)));
  const size = (css: number) => Math.max(1, Math.floor(css * fit + 1e-6));
  const out = { width: size(content.width), height: size(content.height) };
  const step = Math.max(1, Math.floor(tileMaxPx / deviceScale));
  const cuts = (length: number, outLength: number) => {
    const list: { start: number; length: number; from: number; to: number }[] = [];
    const edge = (css: number) => css >= length ? outLength : Math.min(outLength, Math.round(css * fit));
    for (let start = 0; start === 0 || start < length; start += step) {
      const part = Math.min(step, length - start);
      list.push({ start, length: part, from: edge(start), to: edge(start + part) });
    }
    return list;
  };
  const columns = cuts(content.width, out.width);
  const tiles = cuts(content.height, out.height).flatMap(row => columns.map((column): ShotTile => ({
    clip: { x: column.start * zoom, y: row.start * zoom, width: column.length * zoom, height: row.length * zoom, scale: 1 },
    dest: { x: column.from, y: row.from, width: column.to - column.from, height: row.to - row.from },
  })));
  return { ...out, tiles };
}

/**
 * Output size for a viewport shot taken without a clip (screenshotParams). width/height = the decoded image in device px,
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
