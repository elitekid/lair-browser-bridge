import { describe, it, expect } from "vitest";
import { initialStats, statsOnSent, statsReport } from "../../src/compute/stats";

describe("screencast stats", () => {
  it("initializes an empty window and reports zero without elapsed time", () => {
    const state = initialStats(100);
    expect(state).toEqual({ windowStart: 100, frames: 0, bytes: 0, lastSource: "screencast" });
    expect(statsReport(state, 100)).toEqual({
      report: { fps: 0, avgBytes: 0, source: "screencast" }, state,
    });
  });

  it("counts sent frames and bytes, rounds the report, and clears counters", () => {
    const first = statsOnSent(initialStats(100), 0, "screencast");
    const state = statsOnSent(first, 101, "screenshot");
    expect(first).toMatchObject({ frames: 1, bytes: 0, lastSource: "screencast" });
    expect(state).toMatchObject({ frames: 2, bytes: 101, lastSource: "screenshot" });
    expect(statsReport(state, 3150)).toEqual({
      report: { fps: 0.7, avgBytes: 51, source: "screenshot" },
      state: { windowStart: 3150, frames: 0, bytes: 0, lastSource: "screenshot" },
    });
    expect(statsReport(state, 100).report.fps).toBe(0);
  });
});
