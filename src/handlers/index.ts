import type { Emit, Handlers, MethodHandler } from "../protocol";
import { ensureAttached, installDebugger } from "../cdp";
import { checkParams } from "../compute/misc";
import { BridgeError, E, M } from "../protocol";
import { input } from "./input";
import { pageMethods } from "./page";
import { pointer } from "./pointer";
import { screencast, type EndReason } from "./screencast";
import { tabs } from "./tabs";
import { windowMethods, installWindows } from "./window";

const tab = { tabId: "number" };
const expect = { expectOrigin: "string?", expectDocumentId: "string?" };
const point = { ...tab, ...expect, ref: "string?", x: "number?", y: "number?" };
const ack = { streamId: "string", frameId: "number" };
const specs: Record<string, Record<string, string>> = {
  [M.tabsList]: { lairOwnedOnly: "boolean?" }, [M.tabsOpen]: { url: "string", background: "boolean?" },
  [M.tabsClose]: tab, [M.tabsActivate]: { ...tab, by: "string?" }, [M.tabAttach]: tab, [M.tabDetach]: tab,
  [M.windowEnsure]: { width: "number?", height: "number?" }, [M.windowShow]: { windowId: "number" },
  [M.pageNavigate]: { ...tab, url: "string", waitUntil: "string?" },
  [M.pageBack]: tab, [M.pageForward]: tab, [M.pageReload]: tab, [M.pageSignals]: tab,
  [M.pageRead]: { ...tab, includeHidden: "boolean?", maxChars: "number?" },
  [M.pageScreenshot]: { ...tab, format: "string?", quality: "number?", fullPage: "boolean?", maxWidth: "number?" },
  [M.pageClick]: { ...point, button: "string?", clickCount: "number?" }, [M.pageHover]: point,
  [M.pageScroll]: { ...tab, ...expect, ref: "string?", dx: "number?", dy: "number?" },
  [M.pageType]: { ...tab, ...expect, ref: "string?", text: "string", clear: "boolean?" },
  [M.pagePress]: { ...tab, ...expect, key: "string", modifiers: "string[]?" },
  [M.pageUpload]: { ...tab, ...expect, ref: "string", files: "string[]" },
  [M.pageSelect]: { ...tab, ...expect, ref: "string", values: "string[]" },
  [M.pageWait]: { ...tab, ref: "string?", text: "string?", ms: "number?" },
  [M.pageEvaluate]: { ...tab, ...expect, expression: "string", awaitPromise: "boolean?" },
  [M.screencastStart]: { ...tab, quality: "number?", maxWidth: "number?", maxHeight: "number?", everyNthFrame: "number?", maxFps: "number?" },
  [M.screencastStop]: { streamId: "string" }, [M.screencastAck]: ack,
  [M.inputMouse]: { ...tab, kind: "string", x: "number", y: "number", button: "string?", clickCount: "number?", deltaX: "number?", deltaY: "number?", modifiers: "number?" },
  [M.inputKey]: { ...tab, kind: "string", key: "string", code: "string", text: "string?", modifiers: "number?" },
  [M.inputText]: { ...tab, text: "string" },
};

function validate(name: string, p: Record<string, any>) {
  const spec = { ...specs[name], timeoutMs: "number?" };
  const message = checkParams(p, spec);
  if (message) throw new BridgeError(E.badParams, message);
  const bad = (key: string) => { throw new BridgeError(E.badParams, "Invalid " + key); };
  const choices: Record<string, string[]> = {
    waitUntil: ["load", "domcontentloaded", "none"], format: ["jpeg", "png"], by: ["user", "agent"],
    button: name === M.inputMouse ? ["left", "right", "middle", "none"] : ["left", "right", "middle"],
    kind: name === M.inputMouse ? ["move", "up", "down", "wheel"] : ["up", "down"],
  };
  for (const [key, values] of Object.entries(choices)) {
    if (key in spec && p[key] !== undefined && !values.includes(p[key])) bad(key);
  }
  for (const [key, type] of Object.entries(spec)) {
    if (!type.startsWith("number") || p[key] === undefined) continue;
    const value = p[key];
    if (!Number.isFinite(value)) bad(key);
    if (["width", "height", "maxWidth", "maxHeight", "everyNthFrame", "clickCount"].includes(key) &&
      (!Number.isInteger(value) || value < (name === M.inputMouse && key === "clickCount" ? 0 : 1))) bad(key);
    if (key === "maxFps" && (value <= 0 || !Number.isFinite(1000 / value))) bad(key);
    if (["quality", "tabId", "windowId", "ms", "timeoutMs", "maxChars", "frameId", "modifiers"].includes(key) &&
      (!Number.isInteger(value) || value < 0)) bad(key);
    if (key === "quality" && value > 100) bad(key);
  }
  if (name === M.pagePress && p.modifiers?.some((m: string) => !["Alt", "Meta", "Shift", "Control"].includes(m))) bad("modifiers");
}

let handlers: Handlers | undefined;
let output: Emit;
export function createHandlers(emit: Emit): Handlers {
  output = emit;
  if (handlers) return handlers;
  const forward: Emit = (name, params) => output(name, params);
  installDebugger();
  installWindows();
  const cast = screencast(forward);
  const humanInput = input();
  const aiPointer = pointer(forward, id => cast.watching(id));
  const forgetTab = (id: number, reason: EndReason) => {
    cast.forgetTab(id, reason);
    humanInput.cancelTab(id);
    aiPointer.forgetTab(id);
  };
  const methods: Handlers["methods"] = Object.create(null);
  for (const [name, handle] of Object.entries({ ...tabs(forward, forgetTab), ...windowMethods, ...pageMethods(aiPointer), ...cast.methods })) {
    methods[name] = async (p = {}, expired) => {
      validate(name, p);
      // page.wait / page.navigate attach inside their own deadline (PROTOCOL: timeoutMs counts from the request start).
      if (name.startsWith("page.") && name !== M.pageWait && name !== M.pageNavigate) await ensureAttached(p.tabId);
      return (handle as MethodHandler)(p, expired);
    };
  }
  const events: Handlers["events"] = Object.create(null);
  for (const [name, handle] of Object.entries({ ...humanInput.events, ...cast.events })) {
    events[name] = p => {
      try { validate(name, p); handle(p); }
      catch (error) { console.warn(error); }
    };
  }
  handlers = { methods, events, reset: () => {
    cast.stopAll();
    humanInput.cancelAll();
    aiPointer.reset();
  } };
  return handlers;
}
