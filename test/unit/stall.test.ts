import { describe, it, expect } from "vitest";
import { fallbackShot, stallAction, stallReason } from "../../src/compute/stall";

describe("screencast stalls", () => {
  it("takes a screenshot at the stall and cooldown boundaries for live tabs", () => {
    const input = {
      now: 1500, lastScreencastFrameAt: 0, lastShotAt: 500,
      shotFailures: 0, shotInFlight: false, stalledReported: false, tabAlive: true,
    };
    expect(stallAction(input)).toBe("screenshot");
    expect(stallAction({ ...input, now: 1499 })).toBe("none");
    expect(stallAction({ ...input, tabAlive: false })).toBe("none");
    expect(stallAction({ ...input, lastShotAt: 501 })).toBe("none");
    expect(stallAction({ ...input, shotInFlight: true })).toBe("none");
    expect(stallAction({ ...input, shotFailures: 2 })).toBe("report_stalled");
    expect(stallAction({ ...input, shotFailures: 2, stalledReported: true })).toBe("screenshot");
    expect(stallAction({ ...input, shotFailures: 2, stalledReported: true, lastShotAt: 501 })).toBe("none");
    expect(stallAction({ ...input, lastShotAt: null })).toBe("screenshot");
  });

  it("reports a timed-out pending capture once without starting another", () => {
    const input = {
      now: 5000, lastScreencastFrameAt: 0, lastShotAt: 1500,
      shotFailures: 1, shotInFlight: true, shotTimedOut: true, stalledReported: false, tabAlive: true,
    };
    expect(stallAction(input)).toBe("report_stalled");
    expect(stallAction({ ...input, stalledReported: true })).toBe("none");
    expect(stallAction({ ...input, stalledReported: true, shotInFlight: false, shotTimedOut: false })).toBe("screenshot");
  });

  it("skips the fallback shot on a visible page that already showed a frame, unless stalled was reported", () => {
    expect(fallbackShot({ shown: true, visibility: "visible", stalledReported: false })).toBe(false);
    expect(fallbackShot({ shown: false, visibility: "visible", stalledReported: false })).toBe(true);
    expect(fallbackShot({ shown: true, visibility: "hidden", stalledReported: false })).toBe(true);
    expect(fallbackShot({ shown: true, visibility: null, stalledReported: false })).toBe(true);
    expect(fallbackShot({ shown: true, visibility: "visible", stalledReported: true })).toBe(true);
  });

  it("prefers minimized to hidden and otherwise reports unknown", () => {
    expect(stallReason("minimized", false)).toBe("minimized");
    expect(stallReason("normal", false)).toBe("hidden");
    expect(stallReason("normal", true)).toBe("unknown");
    expect(stallReason(undefined, undefined)).toBe("unknown");
  });
});
