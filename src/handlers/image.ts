/** Screenshots (PROTOCOL 2.5 page.screenshot, 2.6 screenshot fallback). */

import { screenshotParams, shotResize, type ShotTile } from "../compute/frame";
import { onEvent, send } from "../cdp";
import { BridgeError, E, LIMITS } from "../protocol";

export async function toBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/**
 * Width and height from the start of a PNG (IHDR) or JPEG (the first SOF marker) in base64, without decoding the image.
 * Chrome puts both in the first few hundred bytes; undefined when they are not within the first 3 KB.
 */
function headerSize(data: string, format: "jpeg" | "png"): { width: number; height: number } | undefined {
  let head: string;
  try { head = atob(data.slice(0, LIMITS.shotHeaderChars)); } catch { return undefined; }
  const byte = (i: number) => head.charCodeAt(i);
  const u16 = (i: number) => byte(i) << 8 | byte(i + 1);
  if (format === "png") {
    if (head.length < 24 || head.slice(12, 16) !== "IHDR") return undefined;
    return { width: u16(16) * 65536 + u16(18), height: u16(20) * 65536 + u16(22) };
  }
  for (let i = 2; i + 9 < head.length;) {
    if (byte(i) !== 0xff) return undefined;
    const marker = byte(i + 1);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: u16(i + 7), height: u16(i + 5) };
    }
    i += 2 + u16(i + 2);
  }
  return undefined;
}

/**
 * Captures what the tab shows, as it is (no clip, so Chrome emulates nothing and the page does not move), then scales the
 * device-pixel image down to CSS px within maxWidth/maxHeight. The bytes are kept untouched when no scaling is needed
 * (device scale 1 and within the limits). width/height are the output image size, cssWidth/cssHeight what it shows in CSS px.
 */
export async function viewportShot(tabId: number, shot: {
  params: Record<string, unknown>; format: "jpeg" | "png"; quality: number; deviceScale: number; maxWidth: number; maxHeight?: number;
}, timeoutMs?: number, onCommand?: (command: Promise<unknown>) => void):
  Promise<{ data: string; width: number; height: number; cssWidth: number; cssHeight: number }> {
  const { data } = await send(tabId, "Page.captureScreenshot", shot.params, timeoutMs, onCommand);
  const mime = `image/${shot.format}`;
  const deviceScale = shot.deviceScale > 0 ? shot.deviceScale : 1;
  const sizeOf = (image: { width: number; height: number }) => shotResize({ width: image.width, height: image.height,
    deviceScale: shot.deviceScale, maxWidth: shot.maxWidth, maxHeight: shot.maxHeight });
  // The view in CSS px, scroll bars included (the capture is the whole view, which can be wider than clientWidth).
  const viewOf = (image: { width: number; height: number }) => ({ cssWidth: image.width / deviceScale, cssHeight: image.height / deviceScale });
  // Most shots need no scaling (device scale 1, within the limits): the header gives the size, nothing is decoded.
  const header = headerSize(data, shot.format);
  if (header && !sizeOf(header).resize) return { data, width: header.width, height: header.height, ...viewOf(header) };
  const bitmap = await createImageBitmap(await (await fetch(`data:${mime};base64,${data}`)).blob());
  try {
    const size = sizeOf(bitmap);
    const view = viewOf(bitmap);
    if (!size.resize) return { data, width: size.width, height: size.height, ...view };
    const canvas = new OffscreenCanvas(size.width, size.height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("no 2d context");
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, size.width, size.height);
    const blob = await canvas.convertToBlob(shot.format === "jpeg" ? { type: mime, quality: shot.quality / 100 } : { type: mime });
    return { data: await toBase64(blob), width: size.width, height: size.height, ...view };
  } finally {
    bitmap.close();
  }
}

/**
 * PROTOCOL 2.5: the page can move on mid-shot, and Chrome may then never answer a capture. Once the main frame has
 * navigated, `capture` gives a command LIMITS.shotNavigationMs more (Chrome should be done with it before the next
 * shot starts), then fails. `moved` throws if the page navigated.
 */
export async function watchNavigation<T>(tabId: number,
  run: (capture: <R>(command: Promise<R>) => Promise<R>, moved: () => void) => Promise<T>): Promise<T> {
  const message = "Page navigated during the screenshot";
  const error = () => new BridgeError(E.cdpError, message, { cdp: message });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  const gaveUp = new Promise<never>((_, reject) => {
    unsubscribe = onEvent((id, method, p) => {
      if (id !== tabId || method !== "Page.frameNavigated" || p.frame?.parentId) return;
      timer ??= setTimeout(() => reject(error()), LIMITS.shotNavigationMs);
    });
  });
  gaveUp.catch(() => {}); // it can fire between two commands; the next race still sees it
  try {
    return await run(command => Promise.race([command, gaveUp]), () => { if (timer !== undefined) throw error(); });
  } finally {
    unsubscribe!();
    clearTimeout(timer);
  }
}

/**
 * A full-page shot cut as compute/frame fullPagePlan says, drawn into one image of the planned size. One decoded piece is
 * held at a time; a single piece that already has the planned size is returned as it came.
 */
export async function fullPageShot(tabId: number, plan: { width: number; height: number; tiles: ShotTile[] },
  format: "jpeg" | "png", quality: number, expired?: () => boolean): Promise<string> {
  const mime = `image/${format}`;
  let canvas: OffscreenCanvas | undefined;
  let context: OffscreenCanvasRenderingContext2D | null = null;
  const whole = await watchNavigation(tabId, async (capture, moved) => {
    for (const { clip, dest } of plan.tiles) {
      // Lair already got `timeout`: do not go on capturing a very long page.
      if (expired?.()) throw new BridgeError(E.timeout, "Screenshot timed out");
      const { data } = await capture(send(tabId, "Page.captureScreenshot",
        { ...screenshotParams(format, quality), clip, captureBeyondViewport: true }));
      if (plan.tiles.length > 1) moved(); // pieces of two documents do not make one picture
      const header = plan.tiles.length === 1 ? headerSize(data, format) : undefined;
      if (header?.width === plan.width && header.height === plan.height) return data;
      if (!context) {
        canvas = new OffscreenCanvas(plan.width, plan.height);
        context = canvas.getContext("2d");
        if (!context) throw new Error("no 2d context");
        context.imageSmoothingQuality = "high";
      }
      const bitmap = await createImageBitmap(await (await fetch(`data:${mime};base64,${data}`)).blob());
      try {
        context.drawImage(bitmap, dest.x, dest.y, dest.width, dest.height);
      } finally {
        bitmap.close();
      }
    }
  });
  if (whole !== undefined) return whole;
  const blob = await canvas!.convertToBlob(format === "jpeg" ? { type: mime, quality: quality / 100 } : { type: mime });
  return toBase64(blob);
}
