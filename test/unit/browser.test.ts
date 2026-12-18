import { describe, it, expect } from "vitest";
import { identifyBrowser, type BrowserSignals } from "../../src/compute/browser";

const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
const base: BrowserSignals = { brands: [], userAgent: UA, braveApi: false, vivaldiWindow: false };
const list = (...pairs: [string, string][]) => pairs.map(([brand, version]) => ({ brand, version }));

describe("browser identity", () => {
  it("names Chrome, Edge and plain Chromium with their product versions", () => {
    expect(identifyBrowser({ ...base, brands: ["Google Chrome", "Chromium"],
      fullVersionList: list(["Google Chrome", "159.0.8154.59"], ["Chromium", "159.0.8154.59"]) }))
      .toEqual({ name: "chrome", version: "159.0.8154.59", engineVersion: "159.0.8154.59" });
    expect(identifyBrowser({ ...base, brands: ["Microsoft Edge", "Chromium"],
      fullVersionList: list(["Microsoft Edge", "143.0.3650.5"], ["Chromium", "143.0.7499.4"]) }))
      .toEqual({ name: "edge", version: "143.0.3650.5", engineVersion: "143.0.7499.4" });
    expect(identifyBrowser({ ...base, brands: ["Chromium"], fullVersionList: list(["Chromium", "159.0.8154.59"]) }))
      .toEqual({ name: "chromium", version: "159.0.8154.59", engineVersion: "159.0.8154.59" });
  });

  it("names Whale with the Whale version and the Chromium engine version", () => {
    const ua = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/156.0.0.0 Whale/5.41.429.7 Safari/537.36";
    expect(identifyBrowser({ ...base, userAgent: ua, brands: ["Whale", "Chromium"],
      fullVersionList: list(["Whale", "5.41.429.7"], ["Chromium", "156.0.8078.100"]) }))
      .toEqual({ name: "whale", version: "5.41.429.7", engineVersion: "156.0.8078.100" });
    // No fullVersionList answer: the UA still names Whale and both versions.
    expect(identifyBrowser({ ...base, userAgent: ua }))
      .toEqual({ name: "whale", version: "5.41.429.7", engineVersion: "156.0.0.0" });
  });

  it("names Vivaldi by its window key although it reports the Google Chrome brand", () => {
    expect(identifyBrowser({ ...base, vivaldiWindow: true, brands: ["Google Chrome", "Chromium"],
      fullVersionList: list(["Google Chrome", "159.0.8154.59"], ["Chromium", "159.0.8154.59"]) }))
      .toEqual({ name: "vivaldi", version: "159.0.8154.59", engineVersion: "159.0.8154.59" });
  });

  it("names Brave by brand or by navigator.brave", () => {
    expect(identifyBrowser({ ...base, braveApi: true, brands: ["Chromium"], fullVersionList: list(["Chromium", "159.0.1.2"]) }))
      .toEqual({ name: "brave", version: "159.0.1.2", engineVersion: "159.0.1.2" });
    expect(identifyBrowser({ ...base, brands: ["Brave", "Chromium"], fullVersionList: list(["Brave", "159.1.0"], ["Chromium", "159.0.1.2"]) }))
      .toEqual({ name: "brave", version: "159.1.0", engineVersion: "159.0.1.2" });
  });

  it("falls back to the UA engine version, then 0", () => {
    expect(identifyBrowser(base)).toEqual({ name: "chromium", version: "159.0.0.0", engineVersion: "159.0.0.0" });
    expect(identifyBrowser({ ...base, userAgent: "" })).toEqual({ name: "chromium", version: "0", engineVersion: "0" });
    expect(identifyBrowser({ ...base, brands: ["Opera", "Chromium"] }).name).toBe("opera");
  });
});
