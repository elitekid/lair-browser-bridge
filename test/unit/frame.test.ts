import { describe, it, expect } from "vitest";
import { adjustForFrameBytes, base64Bytes, fitScale, screenshotPlan } from "../../src/compute/frame";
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

  it("plans viewport JPEG and full-page PNG with rounded output sizes", () => {
    const sizes = { viewport: { x: 0, y: 0, width: 400, height: 201 }, content: { width: 800, height: 1010 }, deviceScale: 1 };
    const common = { ...sizes, maxWidth: 200, quality: 70 };
    expect(screenshotPlan({ ...common, fullPage: false, format: "jpeg" })).toStrictEqual({
      width: 200, height: 101,
      params: {
        format: "jpeg", quality: 70, fromSurface: true,
        clip: { x: 0, y: 0, width: 400, height: 201, scale: 0.5 },
      },
    });
    expect(screenshotPlan({ ...common, fullPage: true, format: "png" })).toStrictEqual({
      width: 200, height: 253,
      params: {
        format: "png", fromSurface: true, captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: 800, height: 1010, scale: 0.25 },
      },
    });
  });

  it("clips the scrolled viewport, keeps fullPage at the origin and honours maxHeight", () => {
    const sizes = { viewport: { x: 10, y: 300, width: 400, height: 200 }, content: { width: 800, height: 1000 }, deviceScale: 1 };
    const common = { ...sizes, maxWidth: 400, quality: 70, format: "jpeg" as const };
    expect(screenshotPlan({ ...common, fullPage: false }).params.clip)
      .toEqual({ x: 10, y: 300, width: 400, height: 200, scale: 1 });
    expect(screenshotPlan({ ...common, fullPage: true }).params.clip)
      .toEqual({ x: 0, y: 0, width: 800, height: 1000, scale: 0.5 });
    expect(screenshotPlan({ ...common, fullPage: false, maxHeight: 100 })).toMatchObject({ width: 200, height: 100 });
  });

  it("divides the clip scale by the device scale so high-DPI images stay in CSS px", () => {
    const plan = { viewport: { x: 0, y: 0, width: 1100, height: 600 }, content: { width: 1100, height: 600 },
      maxWidth: 1600, quality: 70, format: "jpeg" as const, fullPage: false };
    expect(screenshotPlan({ ...plan, deviceScale: 2 })).toMatchObject({ width: 1100, height: 600, params: { clip: { scale: 0.5 } } });
    expect(screenshotPlan({ ...plan, maxWidth: 550, deviceScale: 2 }).params.clip).toMatchObject({ scale: 0.25 });
    expect(screenshotPlan({ ...plan, deviceScale: 0 }).params.clip).toMatchObject({ scale: 1 });
  });
});
