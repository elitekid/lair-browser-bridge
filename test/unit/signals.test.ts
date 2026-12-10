import { describe, it, expect } from "vitest";
import { buildSignals, isCaptchaUrl, pickHeaders } from "../../src/compute/signals";

describe("page signals", () => {
  it("normalizes allowed headers and drops cookies and unknown headers", () => {
    expect(pickHeaders({ Server: "edge", "CF-Ray": "123", "Set-Cookie": "secret" }))
      .toEqual({ server: "edge", "cf-ray": "123" });
    expect(pickHeaders({ "Set-Cookie": "secret" })).toBeNull();
    expect(pickHeaders(null)).toBeNull();
  });

  it("recognizes captcha providers case-insensitively", () => {
    for (const url of [
      "https://www.google.com/recaptcha/api.js", "https://js.HCAPTCHA.com/1/api.js",
      "https://challenges.cloudflare.com/turnstile/v0/api.js", "https://client-api.arkoselabs.com",
      "https://client-api.funcaptcha.com", "https://static.geetest.com",
    ]) expect(isCaptchaUrl(url)).toBe(true);
    expect(isCaptchaUrl("https://example.com/app.js")).toBe(false);
    expect(isCaptchaUrl("")).toBe(false);
  });

  it("combines DOM and network facts and only includes meaningful optional fields", () => {
    const dom = {
      url: "https://example.com/final", title: "Title", text: "  First\n second ",
      hasPasswordField: false, frameUrls: [], scriptUrls: [], captchaElements: false,
    };
    expect(buildSignals(dom, { redirectChain: [dom.url] })).toStrictEqual({
      url: dom.url, finalUrl: dom.url, title: dom.title, textSample: "First second",
      hasPasswordField: false, hasCaptchaFrame: false,
    });
    const net = {
      requestUrl: "https://example.com", finalUrl: "https://example.com/ignored", status: 403,
      headers: { "Retry-After": "10" }, redirectChain: ["https://example.com", dom.url],
    };
    expect(buildSignals({ ...dom, text: "x".repeat(2001), scriptUrls: ["https://js.hcaptcha.com"] }, net))
      .toStrictEqual({
        url: net.requestUrl, finalUrl: dom.url, title: dom.title, status: 403, textSample: "x".repeat(2000),
        hasPasswordField: false, hasCaptchaFrame: true, responseHeaders: { "retry-after": "10" },
        redirectChain: net.redirectChain,
      });
    expect(buildSignals({ ...dom, captchaElements: true }, {}).hasCaptchaFrame).toBe(true);
  });
});
