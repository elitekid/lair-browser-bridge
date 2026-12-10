import { LIMITS, type PageSignals } from "../protocol";

/** Collected in the page by src/injected/collectSignals.ts. */
export type RawSignalsDom = {
  url: string;
  title: string;
  text: string; // body innerText, may be long
  hasPasswordField: boolean;
  frameUrls: string[]; // src of all iframes
  scriptUrls: string[]; // src of all script tags
  captchaElements: boolean; // .g-recaptcha / .h-captcha / .cf-turnstile / [data-sitekey] present
};

/** Main-document network facts tracked from CDP Network events for the tab's last top-level navigation. */
export type MainDocNetwork = {
  requestUrl?: string; // first URL of the navigation
  finalUrl?: string; // URL after redirects
  status?: number;
  headers?: Record<string, string>; // raw response headers of the final response
  redirectChain?: string[]; // every URL in order, including requestUrl and finalUrl
};

/** Header names worth passing on (lower-case): server, cf-ray, cf-mitigated, retry-after, x-amz-cf-id, x-cache, location, content-type, set-cookie is NOT included. */
export const SIGNAL_HEADERS: readonly string[] = [
  "server",
  "cf-ray",
  "cf-mitigated",
  "cf-cache-status",
  "retry-after",
  "x-amz-cf-id",
  "x-cache",
  "x-datadome",
  "x-akamai-transformed",
  "content-type",
  "www-authenticate",
];

/** Case-insensitive pick of SIGNAL_HEADERS; keys lower-cased; null when nothing picked. */
export function pickHeaders(headers: Record<string, string> | null): Record<string, string> | null {
  const picked: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    const name = key.toLowerCase();
    if (SIGNAL_HEADERS.includes(name)) picked[name] = value;
  }
  return Object.keys(picked).length ? picked : null;
}

/** True for recaptcha / hcaptcha / cloudflare turnstile / arkose(funcaptcha) / geetest URLs. */
export function isCaptchaUrl(url: string): boolean {
  return /recaptcha|hcaptcha|turnstile|challenges\.cloudflare\.com|arkoselabs|funcaptcha|geetest/i.test(url);
}

/**
 * url = net.requestUrl ?? dom.url, finalUrl = dom.url (what the page is on now), status = net.status,
 * textSample = first LIMITS.signalsTextSample chars of whitespace-collapsed dom.text, hasCaptchaFrame = captchaElements || any frame/script url isCaptchaUrl,
 * responseHeaders = pickHeaders(net.headers ?? null), redirectChain only when it has 2+ entries.
 */
export function buildSignals(dom: RawSignalsDom, net: MainDocNetwork): PageSignals {
  const responseHeaders = pickHeaders(net.headers ?? null);
  return {
    url: net.requestUrl ?? dom.url,
    finalUrl: dom.url,
    title: dom.title,
    textSample: dom.text.replace(/\s+/g, " ").trim().slice(0, LIMITS.signalsTextSample),
    hasPasswordField: dom.hasPasswordField,
    hasCaptchaFrame: dom.captchaElements || dom.frameUrls.some(isCaptchaUrl) || dom.scriptUrls.some(isCaptchaUrl),
    ...(net.status !== undefined && { status: net.status }),
    ...(responseHeaders && { responseHeaders }),
    ...(net.redirectChain && net.redirectChain.length >= 2 && { redirectChain: net.redirectChain }),
  };
}
