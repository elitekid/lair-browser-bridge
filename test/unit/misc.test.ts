import { describe, it, expect } from "vitest";
import { backoffMs, checkParams, documentMismatch, pickWindowOpen, tabUrl, toTabInfo } from "../../src/compute/misc";

describe("bridge utilities", () => {
  it("doubles reconnect delays up to 30 seconds", () => {
    expect([0, 1, 2, 3, 4, 5, 1000].map(backoffMs)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });

  it("does not give a waiting tab the window open of another new tab", () => {
    const opens = [{ url: "https://child.example/", at: 1990 }];
    // Came 1 s before the event: its own tab may not be here yet.
    expect(pickWindowOpen(opens, "https://other.example/", true, 1000, [])).toBe(-1);
    // Came 0.3 s before the event, and another waiting tab came right with it.
    expect(pickWindowOpen(opens, "", true, 1700, [2000])).toBe(-1);
    // The tab that came with the event takes it, by time or at once by address.
    expect(pickWindowOpen(opens, "", true, 2000, [1700])).toBe(0);
    expect(pickWindowOpen(opens, "https://child.example/", false, 2000, [1990])).toBe(0);
    // A redirected child: another address, the event shortly before or after the tab came.
    expect(pickWindowOpen(opens, "https://moved.example/", true, 2010, [])).toBe(0);
    expect(pickWindowOpen(opens, "https://moved.example/", true, 1900, [])).toBe(0);
    expect(pickWindowOpen(opens, "https://moved.example/", false, 2010, [])).toBe(-1);
    // Older than the match window.
    expect(pickWindowOpen(opens, "https://child.example/", true, 3000, [])).toBe(-1);
  });

  it("takes a tab's url, else its pending url (Windows first tab), else empty", () => {
    expect(tabUrl({ url: "https://a.example/", pendingUrl: "https://b.example/" })).toBe("https://a.example/");
    expect(tabUrl({ url: "", pendingUrl: "http://127.0.0.1:5/" })).toBe("http://127.0.0.1:5/");
    expect(tabUrl({})).toBe("");
  });

  it("maps tabs and falls back to a pending URL or empty strings", () => {
    const tab = { windowId: 2, active: true };
    expect(toTabInfo(tab, false, false)).toBeNull();
    expect(toTabInfo({ ...tab, id: 0, pendingUrl: "https://example.com", favIconUrl: "" }, false, true))
      .toStrictEqual({
        tabId: 0, windowId: 2, active: true, url: "https://example.com", title: "",
        attached: false, lairOwned: true, status: "loading",
      });
    expect(toTabInfo({ ...tab, id: 1 }, false, false)?.url).toBe("");
    expect(toTabInfo({ ...tab, id: 1, url: "", pendingUrl: "https://example.net" }, false, false)?.url)
      .toBe("https://example.net");
    expect(toTabInfo({
      ...tab, id: 1, url: "https://example.com", pendingUrl: "https://example.org",
      title: "Example", status: "complete", favIconUrl: "icon.png",
    }, true, false)).toMatchObject({
      title: "Example", url: "https://example.com", attached: true, status: "complete", favIconUrl: "icon.png",
    });
  });

  it("names the opener only when given one, never from Chrome's own openerTabId", () => {
    const tab = { id: 5, windowId: 2, active: false, openerTabId: 9 };
    expect(toTabInfo(tab, true, true, 3)?.openerTabId).toBe(3);
    expect(toTabInfo(tab, true, true, 0)?.openerTabId).toBe(0);
    expect(toTabInfo(tab, true, true)).not.toHaveProperty("openerTabId");
  });

  it("validates required, optional, finite, and array values in spec order", () => {
    const spec = { tabId: "number", url: "string?", active: "boolean?", items: "string[]?" };
    expect(checkParams({ tabId: 0, url: "", active: false, items: ["x"], extra: 1 }, spec)).toBeNull();
    expect(checkParams({ tabId: 1 }, spec)).toBeNull();
    expect(checkParams(null, spec)).toBe("params must be an object");
    expect(checkParams([], spec)).toBe("params must be an object");
    expect(checkParams({ url: 1 }, spec)).toBe("params.tabId is required");
    for (const tabId of ["1", NaN, Infinity]) {
      expect(checkParams({ tabId }, spec)).toBe("params.tabId must be a number");
    }
    expect(checkParams({ tabId: 1, active: null }, spec)).toBe("params.active must be a boolean");
    expect(checkParams({ tabId: 1, items: ["x", 1] }, spec)).toBe("params.items must be a string[]");
  });

  it("checks the expected document only for the fields given", () => {
    const now = { url: "https://example.com/a?b#c", documentId: "L1" };
    expect(documentMismatch({}, now)).toBeNull();
    expect(documentMismatch({ expectOrigin: "https://example.com", expectDocumentId: "L1" }, now)).toBeNull();
    expect(documentMismatch({ expectOrigin: "https://example.com" }, { ...now, documentId: "L2" })).toBeNull();
    expect(documentMismatch({ expectOrigin: "https://example.org" }, now)).toStrictEqual({ origin: "https://example.com", documentId: "L1" });
    expect(documentMismatch({ expectDocumentId: "L0" }, now)).toStrictEqual({ origin: "https://example.com", documentId: "L1" });
    expect(documentMismatch({ expectOrigin: "https://example.com" }, { url: "about:blank", documentId: "L3" }))
      .toStrictEqual({ origin: "null", documentId: "L3" });
    expect(documentMismatch({ expectOrigin: "https://example.com" }, { url: "", documentId: "L4" })?.origin).toBe("null");
  });
});
