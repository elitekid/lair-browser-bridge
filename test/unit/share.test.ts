import { describe, it, expect } from "vitest";
import { inheritsOpener } from "../../src/compute/misc";
import { cleanUrl, imagePlan, oneLine, sniffImage, tidyMarkdown } from "../../src/compute/share";

describe("share (PROTOCOL 2.9)", () => {
  it("drops user name and password from addresses only", () => {
    expect(cleanUrl("https://me:secret@example.com/a?b=1#c")).toBe("https://example.com/a?b=1#c");
    expect(cleanUrl("https://example.com/a")).toBe("https://example.com/a");
    expect(cleanUrl("not a url")).toBe("not a url");
  });

  it("tells image types by their first bytes", () => {
    expect(sniffImage([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])).toBe("image/png");
    expect(sniffImage([0xff, 0xd8, 0xff, 0xe0])).toBe("image/jpeg");
    expect(sniffImage([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])).toBe("image/gif");
    expect(sniffImage([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50])).toBe("image/webp");
    expect(sniffImage([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x41, 0x56, 0x49, 0x20])).toBeNull();
    expect(sniffImage(Array.from(new TextEncoder().encode("<svg xmlns")))).toBeNull();
    expect(sniffImage([])).toBeNull();
  });

  it("keeps small known images and scales the longer side to 1568", () => {
    expect(imagePlan(800, 600, "image/webp")).toEqual({ width: 800, height: 600, encode: null });
    expect(imagePlan(1568, 10, "image/png")).toEqual({ width: 1568, height: 10, encode: null });
    expect(imagePlan(3136, 1000, "image/png")).toEqual({ width: 1568, height: 500, encode: "image/png" });
    expect(imagePlan(1000, 4000, "image/jpeg")).toEqual({ width: 392, height: 1568, encode: "image/jpeg" });
    expect(imagePlan(100000, 1, "image/gif")).toEqual({ width: 1568, height: 1, encode: "image/png" });
    expect(imagePlan(300, 200, null)).toEqual({ width: 300, height: 200, encode: "image/png" });
  });

  it("tidies selection markdown and marks a cut", () => {
    expect(tidyMarkdown("  # T\r\n\r\n\r\n\r\npara  \nnext\t\n\n")).toEqual({ markdown: "# T\n\npara\nnext", truncated: false });
    expect(tidyMarkdown("abcdef", 4)).toEqual({ markdown: "abcd", truncated: true });
    expect(tidyMarkdown("   ")).toEqual({ markdown: "", truncated: false });
  });

  it("makes one short line", () => {
    expect(oneLine("  A\n  heading\tline ", 100)).toBe("A heading line");
    expect(oneLine("abcdef", 3)).toBe("abc");
  });

  it("lets a page-opened tab inherit only web and blank addresses (PROTOCOL 2.4)", () => {
    for (const url of ["", "https://a.example/", "http://b.example/x", "about:blank", "data:text/html,x", "blob:https://a/1"]) {
      expect(inheritsOpener(url)).toBe(true);
    }
    for (const url of ["chrome://newtab/", "edge://newtab/", "chrome-extension://abc/popup.html", "file:///tmp/a", "view-source:https://a"]) {
      expect(inheritsOpener(url)).toBe(false);
    }
  });
});
