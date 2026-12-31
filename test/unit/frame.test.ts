import { describe, it, expect } from "vitest";
import { adjustForFrameBytes, base64Bytes, fitScale, fullPagePlan, screenshotParams, shotResize, zoomedMeta } from "../../src/compute/frame";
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

  it("never clips a viewport shot and gives only jpeg a quality", () => {
    expect(screenshotParams("jpeg", 70)).toStrictEqual({ format: "jpeg", fromSurface: true, quality: 70 });
    expect(screenshotParams("png", 70)).toStrictEqual({ format: "png", fromSurface: true });
  });

  it("plans a full-page shot at clip scale 1 and shrinks it in the output", () => {
    const plan = fullPagePlan({ content: { width: 800, height: 1010 }, deviceScale: 2, zoom: 1, maxWidth: 400 });
    expect(plan).toStrictEqual({ width: 400, height: 505, tiles: [{
      clip: { x: 0, y: 0, width: 800, height: 1010, scale: 1 }, dest: { x: 0, y: 0, width: 400, height: 505 },
    }] });
    expect(fullPagePlan({ content: { width: 300, height: 200 }, deviceScale: 0, zoom: 0, maxWidth: 1600 }))
      .toMatchObject({ width: 300, height: 200, tiles: [{ clip: { width: 300, height: 200 } }] });
  });

  it("gives the clip in DIP (CSS px x browser zoom)", () => {
    const plan = fullPagePlan({ content: { width: 600, height: 1000 }, deviceScale: 3, zoom: 1.5, maxWidth: 600 });
    expect(plan.tiles[0]!.clip).toEqual({ x: 0, y: 0, width: 900, height: 1500, scale: 1 });
    expect(plan).toMatchObject({ width: 600, height: 1000 });
  });

  it("cuts a long page into pieces of at most 16384 device px with no gap between them", () => {
    const plan = fullPagePlan({ content: { width: 900, height: 20000 }, deviceScale: 2, zoom: 1, maxWidth: 450 });
    expect(plan).toMatchObject({ width: 450, height: 10000 });
    expect(plan.tiles.map(t => [t.clip.y, t.clip.height, t.dest.y, t.dest.height]))
      .toEqual([[0, 8192, 0, 4096], [8192, 8192, 4096, 4096], [16384, 3616, 8192, 1808]]);
    for (const [zoom, deviceScale, maxWidth] of [[1.5, 3, 700], [1, 1.25, 333]] as const) {
      const { height, tiles } = fullPagePlan({ content: { width: 901, height: 40007 }, deviceScale, zoom, maxWidth });
      tiles.reduce((end, t) => {
        expect(t.dest.y).toBe(end);
        expect(t.clip.height / zoom * deviceScale).toBeLessThanOrEqual(16384);
        return t.dest.y + t.dest.height;
      }, 0);
      expect(tiles.at(-1)!.dest.y + tiles.at(-1)!.dest.height).toBe(height);
    }
  });

  it("cuts a wide page across as well", () => {
    const { tiles } = fullPagePlan({ content: { width: 10000, height: 500 }, deviceScale: 2, zoom: 1, maxWidth: 1600 });
    expect(tiles.map(t => [t.clip.x, t.clip.width, t.dest.x, t.dest.width])).toEqual([[0, 8192, 0, 1311], [8192, 1808, 1311, 289]]);
  });

  it("keeps the output within the longest side and the canvas area", () => {
    expect(fullPagePlan({ content: { width: 1000, height: 131000 }, deviceScale: 1, zoom: 1, maxWidth: 1600 }))
      .toMatchObject({ width: 500, height: 65500 });
    const { width, height } = fullPagePlan({ content: { width: 20000, height: 20000 }, deviceScale: 1, zoom: 1, maxWidth: 20000 });
    expect(width * height).toBeLessThanOrEqual(268_435_456);
    expect(width).toBe(16384);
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
