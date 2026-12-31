import type { Emit, Handlers, MethodHandler } from "../protocol";
import { enableConsole, ensureAttached, installDebugger, pageState, send, setTurn } from "../cdp";
import { checkParams } from "../compute/misc";
import { BridgeError, E, M } from "../protocol";
import { input } from "./input";
import { pageMethods } from "./page";
import { pointer } from "./pointer";
import { screencast, type EndReason } from "./screencast";
import { tabs, undecided } from "./tabs";
import { windowMethods, installWindows } from "./window";

const tab = { tabId: "number" };
const expect = { expectOrigin: "string?", expectDocumentId: "string?" };
const point = { ...tab, ...expect, ref: "string?", x: "number?", y: "number?" };
const ack = { streamId: "string", frameId: "number" };
const specs: Record<string, Record<string, string>> = {
  [M.pageDialog]: { ...tab, accept: "boolean", text: "string?" },
  [M.pageConsole]: tab,
  [M.tabsList]: { lairOwnedOnly: "boolean?", downloadsFor: "string?" }, [M.tabsOpen]: { url: "string", background: "boolean?", conversation: "string?" },
  [M.tabsClose]: tab, [M.tabsActivate]: { ...tab, by: "string?" }, [M.tabAttach]: { ...tab, conversation: "string?" }, [M.tabDetach]: tab,
  [M.windowEnsure]: { left: "number?", top: "number?", focused: "boolean?", width: "number?", height: "number?" }, [M.windowShow]: { windowId: "number" },
  [M.pageNavigate]: { ...tab, url: "string", waitUntil: "string?" },
  [M.pageBack]: tab, [M.pageForward]: tab, [M.pageReload]: tab, [M.pageSignals]: tab,
  [M.pageRead]: { ...tab, includeHidden: "boolean?", maxChars: "number?", selector: "string?" },
  [M.pageScreenshot]: { ...tab, format: "string?", quality: "number?", fullPage: "boolean?", maxWidth: "number?" },
  [M.pageClick]: { ...point, button: "string?", clickCount: "number?" }, [M.pageHover]: point,
  [M.pageScroll]: { ...tab, ...expect, ref: "string?", dx: "number?", dy: "number?" },
  [M.pageType]: { ...tab, ...expect, ref: "string?", text: "string", clear: "boolean?", expectField: "object?" },
  [M.pagePress]: { ...tab, ...expect, key: "string", modifiers: "string[]?" },
  [M.pageUpload]: { ...tab, ...expect, ref: "string", files: "string[]" },
  [M.pageSelect]: { ...tab, ...expect, ref: "string", values: "string[]", expectField: "object?" },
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
  const field = p.expectField;
  if ("expectField" in spec && field !== undefined && (field === null || Array.isArray(field) ||
    [field.type, field.autocomplete].some(value => value !== undefined && typeof value !== "string"))) bad("expectField");
  if (name === M.pagePress && p.modifiers?.some((m: string) => !["Alt", "Meta", "Shift", "Control"].includes(m))) bad("modifiers");
}

let handlers: Handlers | undefined;
let output: Emit;
export function createHandlers(emit: Emit, connected: () => boolean): Handlers {
  output = emit;
  if (handlers) return handlers;
  const forward: Emit = (name, params) => output(name, params);
  installDebugger((tabId, dialog) => { if (!undecided.has(tabId)) forward(M.dialogOpening, { tabId, ...dialog }); });
  installWindows();
  const cast = screencast(forward);
  const humanInput = input(forward, id => cast.streamOf(id));
  const aiPointer = pointer(forward, id => cast.watching(id));
  const forgetTab = (id: number, reason: EndReason) => {
    cast.forgetTab(id, reason);
    humanInput.cancelTab(id);
    aiPointer.forgetTab(id);
  };
  const methods: Handlers["methods"] = Object.create(null);
  for (const [name, handle] of Object.entries({ ...tabs(forward, forgetTab, connected), ...windowMethods, ...pageMethods(aiPointer, cast.holdFrames), ...cast.methods })) {
    methods[name] = async (p = {}, expired) => {
      validate(name, p);
      if (name.startsWith("page.") && typeof p.turnId === "string") setTurn(p.tabId, p.turnId);
      // page.wait / page.navigate attach inside their own deadline (PROTOCOL: timeoutMs counts from the request start).
      if (name.startsWith("page.") && name !== M.pageWait && name !== M.pageNavigate) await ensureAttached(p.tabId, expired);
      return (handle as MethodHandler)(p, expired);
    };
  }
  // PROTOCOL 2.4: page.dialog skips the open-dialog check in send(), and the attach every other page.* gets (the dialog
  // was seen on an attached tab); page.console attaches like any page command and turns capture on the first time.
  methods[M.pageDialog] = async p => {
    validate(M.pageDialog, p);
    if (typeof p.turnId === "string") setTurn(p.tabId, p.turnId);
    await send(p.tabId, "Page.handleJavaScriptDialog", { accept: p.accept, ...(p.text !== undefined && { promptText: p.text }) });
    return {};
  };
  methods[M.pageConsole] = async (p, expired) => {
    validate(M.pageConsole, p);
    if (typeof p.turnId === "string") setTurn(p.tabId, p.turnId);
    await ensureAttached(p.tabId, expired);
    await enableConsole(p.tabId);
    return { lines: pageState(p.tabId)?.lines?.splice(0) ?? [] };
  };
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
