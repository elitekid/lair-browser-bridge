import { describe, expect, it } from "vitest";
import { restoreRun, runSnapshot } from "../../src/compute/run";

const live = [{ tabId: 1, targetId: "A" }, { tabId: 2, targetId: "B" }, { tabId: 3, targetId: "C" }];

describe("runSnapshot", () => {
  it("keeps owned and attached tabs that have a target, with their target ids", () => {
    expect(runSnapshot("s", [1, 9], [2, 1], 7, live)).toEqual({
      sessionId: "s", tabs: [{ tabId: 1, targetId: "A" }, { tabId: 2, targetId: "B" }], owned: [1], attached: [2, 1], lairWindowId: 7,
    });
    expect(runSnapshot("s", [], [], undefined, live)).toEqual({ sessionId: "s", tabs: [], owned: [], attached: [] });
  });
});

describe("restoreRun", () => {
  const saved = runSnapshot("s", [1, 2], [2], 7, live);

  it("brings back the run when a saved tab still has the same target id, keeping only those tabs", () => {
    expect(restoreRun(saved, [{ tabId: 1, targetId: "A" }, { tabId: 2, targetId: "X" }]))
      .toEqual({ sessionId: "s", owned: [1], attached: [], assigned: [], lairWindowId: 7 });
    expect(restoreRun(saved, live)).toEqual({ sessionId: "s", owned: [1, 2], attached: [2], assigned: [], lairWindowId: 7 });
  });

  it("keeps a tab that only has a conversation (a handed-over tab's child)", () => {
    const run = runSnapshot("s", [1], [], undefined, live, [3, 8]);
    expect(run).toMatchObject({ tabs: [{ tabId: 1, targetId: "A" }, { tabId: 3, targetId: "C" }], assigned: [3] });
    expect(restoreRun(run, live)).toEqual({ sessionId: "s", owned: [1], attached: [], assigned: [3] });
  });

  it("starts fresh after a browser restart: same tab ids, new target ids", () => {
    expect(restoreRun(saved, [{ tabId: 1, targetId: "N1" }, { tabId: 2, targetId: "N2" }])).toBeNull();
    expect(restoreRun(saved, [])).toBeNull();
    expect(restoreRun(runSnapshot("s", [], [], 7, live), live)).toBeNull();
  });

  it("ignores anything that is not a saved run", () => {
    for (const bad of [undefined, null, "x", 1, [], {}, { sessionId: "", tabs: [] }, { sessionId: "s" },
      { sessionId: "s", tabs: [{ tabId: "1", targetId: "A" }, null, { tabId: 1, targetId: "" }], owned: [1] }]) {
      expect(restoreRun(bad, live)).toBeNull();
    }
    expect(restoreRun({ sessionId: "s", tabs: [{ tabId: 1, targetId: "A" }], owned: [1, 1, "2", 1.5], attached: "x", lairWindowId: "7" }, live))
      .toEqual({ sessionId: "s", owned: [1], attached: [], assigned: [] });
  });
});
