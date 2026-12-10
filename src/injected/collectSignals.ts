type RawSignalsDom = import("../compute/signals").RawSignalsDom;

export function collectSignals(sampleChars: number, visibleText?: string): RawSignalsDom {
  let text = "";
  if (sampleChars > 0) {
    const bodyText = visibleText ?? document.body?.innerText ?? "";
    const whitespace = /\s+/y;
    for (let i = 0; i < bodyText.length && text.length < sampleChars;) {
      whitespace.lastIndex = i;
      if (whitespace.test(bodyText)) {
        i = whitespace.lastIndex;
        if (i === bodyText.length) break;
        if (text) text += " ";
      }
      if (text.length < sampleChars) text += bodyText[i++];
    }
  }

  let hasPasswordField = false;
  let captchaElements = false;
  const frameUrls: string[] = [];
  const scriptUrls: string[] = [];
  function visit(root: Document | ShadowRoot) {
    hasPasswordField ||= !!root.querySelector("input[type=password]");
    captchaElements ||= !!root.querySelector(".g-recaptcha,.h-captcha,.cf-turnstile,[data-sitekey]");
    root.querySelectorAll<HTMLIFrameElement>("iframe[src]").forEach(frame => frameUrls.push(frame.src));
    root.querySelectorAll<HTMLScriptElement>("script[src]").forEach(script => {
      if (script.src) scriptUrls.push(script.src);
    });
    root.querySelectorAll("*").forEach(el => {
      if (el.shadowRoot) visit(el.shadowRoot);
    });
  }
  visit(document);

  return {
    url: location.href, title: document.title, text, hasPasswordField, frameUrls, scriptUrls, captchaElements,
  };
}
