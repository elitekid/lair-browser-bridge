/** What the service worker can read about the browser it runs in (PROTOCOL 2.3 browser.name and version). */
export type BrowserSignals = {
  /** navigator.userAgentData.brands[].brand */
  brands: string[];
  /** getHighEntropyValues(["fullVersionList"]).fullVersionList, when it answered. */
  fullVersionList?: { brand: string; version: string }[];
  userAgent: string;
  /** navigator.brave exists. */
  braveApi: boolean;
  /** Some chrome.windows window carries Vivaldi's vivExtData key (Vivaldi reports the Google Chrome brand). */
  vivaldiWindow: boolean;
};

export type BrowserIdentity = { name: string; version: string; engineVersion: string };

/** Brands whose fullVersionList entry is the product version (others report the engine version). */
const PRODUCT_BRAND: Record<string, string> = {
  edge: "Microsoft Edge", brave: "Brave", whale: "Whale", chrome: "Google Chrome",
};

/**
 * PROTOCOL 2.3 browser name and versions. name: vivaldi, brave, whale, edge, opera, chrome, else chromium.
 * version: the product version where the browser exposes it, else the engine version. engineVersion: Chromium version.
 */
export function identifyBrowser(s: BrowserSignals): BrowserIdentity {
  const has = (brand: string) => s.brands.includes(brand) || !!s.fullVersionList?.some(b => b.brand === brand);
  const full = (brand: string) => s.fullVersionList?.find(b => b.brand === brand)?.version;
  const engineVersion = full("Chromium") ?? /(?:Headless)?Chrome\/([\d.]+)/.exec(s.userAgent)?.[1] ?? "0";
  const name = s.vivaldiWindow ? "vivaldi"
    : s.braveApi || has("Brave") ? "brave"
    : has("Whale") || /\bWhale\//.test(s.userAgent) ? "whale"
    : has("Microsoft Edge") ? "edge"
    : has("Opera") ? "opera"
    : has("Google Chrome") ? "chrome"
    : "chromium";
  const product = PRODUCT_BRAND[name];
  const version = (product && full(product)) ||
    (name === "whale" ? /\bWhale\/([\d.]+)/.exec(s.userAgent)?.[1] : undefined) || engineVersion;
  return { name, version, engineVersion };
}
