import { describe, it, expect } from "vitest";
import { adjustForFrameBytes, base64Bytes, fitScale, screenshotPlan, shotResize, zoomedMeta } from "../../src/compute/frame";
import { LIMITS } from "../../src/protocol";

describe("frame sizing", () => {
  it("counts decoded bytes for padded, unpadded, and empty frames", () => {
    expect(["", "Zg==", "Zm8=", "Zm9v", "Zg"].map(base64Bytes)).toEqual([0, 1, 2, 3, 1]);
  });

  it("reduces quality before dimensions and stops at the floors", () => {
    const current = { quality: 35, maxWidth: 501, maxHeight: 240 };
    expect(adjustForFrameBytes(current, LIMITS.frameMaxBytes)).toBeNull();
    expect(adjustForFrameBytes(current, 101, 100)).toEqual({ ...current, quality: 30 });
    expect(adjustForFrameBytes({ ...current, quality: 30 }, 101, 100))
      .toEqual({ quality: 30, maxWidth: 376, maxHeight: 200 });
    expect(adjustForFrameBytes({ quality: 30, maxWidth: 320, maxHeight: 200 }, 101, 100)).toBeNull();
    // never grows a max that is already below the floor
    expect(adjustForFrameBytes({ quality: 30, maxWidth: 160, maxHeight: 1080 }, 101, 100))
      .toEqual({ quality: 30, maxWidth: 160, maxHeight: 810 });
  });

  it("fits the width without enlarging or dividing by zero", () => {
    expect(fitScale(800, 400)).toBe(0.5);
    expect(fitScale(400, 800)).toBe(1);
    expect(fitScale(0, 800)).toBe(1);
  });

  it("plans a viewport JPEG without a clip and a full-page PNG with one, with rounded output sizes", () => {
    const sizes = { viewport: { x: 0, y: 0, width: 400, height: 201 }, content: { width: 800, height: 1010 }, deviceScale: 1 };
    const common = { ...sizes, maxWidth: 200, quality: 70 };
    expect(screenshotPlan({ ...common, fullPage: false, format: "jpeg" })).toStrictEqual({
      width: 200, height: 101,
      params: { format: "jpeg", quality: 70, fromSurface: true },
    });
    expect(screenshotPlan({ ...common, fullPage: true, format: "png" })).toStrictEqual({
      width: 200, height: 253,
      params: {
        format: "png", fromSurface: true, captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: 800, height: 1010, scale: 0.25 },
      },
    });
  });

  it("never clips a viewport shot, even scrolled or high-DPI; fullPage stays at the origin", () => {
    const sizes = { viewport: { x: 10, y: 300, width: 400, height: 200 }, content: { width: 800, height: 1000 }, deviceScale: 2 };
    const common = { ...sizes, maxWidth: 400, quality: 70, format: "jpeg" as const };
    expect(screenshotPlan({ ...common, fullPage: false }).params).not.toHaveProperty("clip");
    expect(screenshotPlan({ ...common, fullPage: true }).params.clip)
      .toEqual({ x: 0, y: 0, width: 800, height: 1000, scale: 0.25 });
    expect(screenshotPlan({ ...common, fullPage: false, maxHeight: 100 })).toMatchObject({ width: 200, height: 100 });
    expect(screenshotPlan({ ...common, fullPage: true, deviceScale: 0 }).params.clip).toMatchObject({ scale: 0.5 });
  });

  it("scales a device-pixel shot to CSS px within the limits and keeps a fitting one as is", () => {
    expect(shotResize({ width: 1280, height: 800, deviceScale: 1, maxWidth: 1280, maxHeight: 800 }))
      .toStrictEqual({ width: 1280, height: 800, resize: false });
    expect(shotResize({ width: 2560, height: 1600, deviceScale: 2, maxWidth: 1280, maxHeight: 800 }))
      .toStrictEqual({ width: 1280, height: 800, resize: true });
    expect(shotResize({ width: 2200, height: 1200, deviceScale: 2, maxWidth: 550 }))
      .toStrictEqual({ width: 550, height: 300, resize: true });
    expect(shotResize({ width: 1000, height: 2000, deviceScale: 1, maxWidth: 1280, maxHeight: 800 }))
      .toStrictEqual({ width: 400, height: 800, resize: true });
    expect(shotResize({ width: 300, height: 200, deviceScale: 0, maxWidth: 1280 }))
      .toStrictEqual({ width: 300, height: 200, resize: false });
    // a fractional scale never asks for more pixels than the image has
    expect(shotResize({ width: 1001, height: 501, deviceScale: 0.999, maxWidth: 4000 })).toMatchObject({ width: 1001, height: 501 });
  });

  it("turns frame meta from DIP into CSS px by the browser zoom", () => {
    const meta = { deviceWidth: 1151, deviceHeight: 600, pageScaleFactor: 1, offsetTop: 30, scrollOffsetX: 4, scrollOffsetY: 80, timestamp: 1 };
    expect(zoomedMeta(meta, 1)).toBe(meta);
    expect(zoomedMeta(meta, 0)).toBe(meta);
    expect(zoomedMeta(meta, 1.5)).toEqual({ ...meta, deviceWidth: 1151 / 1.5, deviceHeight: 400, offsetTop: 20 });
    expect(zoomedMeta(meta, 0.5)).toMatchObject({ deviceWidth: 2302, deviceHeight: 1200, scrollOffsetY: 80 });
  });
});
