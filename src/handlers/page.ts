import type { FieldExpect, Handlers } from "../protocol";
import type { Pointer, PointerTarget } from "./pointer";
import { documentId as cachedDocument, ensureAttached, send, network, onEvent, untilDialog } from "../cdp";
import { screenshotPlan } from "../compute/frame";
import { clickEvents, pressEvents } from "../compute/input";
import { buildPageRead, fieldExpectation } from "../compute/pageRead";
import { documentMismatch } from "../compute/misc";
import { buildSignals } from "../compute/signals";
import { collectPage } from "../injected/collectPage";
import { collectSignals } from "../injected/collectSignals";
import { BridgeError, DEFAULTS, E, LIMITS, M } from "../protocol";
import { detectBrowser } from "../native";

type Params = Record<string, any>;
type Navigation = { frameId: string; loaderId?: string; errorText?: string };
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function pageTimeout() {
  return new BridgeError(E.timeout, "Page operation timed out");
}

async function withDeadline<T>(timeoutMs: number, run: (remaining: () => number) => Promise<T>): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  const remaining = () => Math.min(LIMITS.maxTimerMs, Math.max(0, deadline - performance.now()));
  if (!remaining()) throw pageTimeout();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(pageTimeout()), remaining());
    });
    return await Promise.race([timeout, run(remaining)]);
  } finally { clearTimeout(timer); }
}

function nonSerialisable() {
  return new BridgeError(E.internal, "Evaluation result is not JSON-serialisable");
}

function byValueError(error: unknown): never {
  if (error instanceof BridgeError && error.code === E.cdpError &&
    /object couldn't be returned by value|object reference chain is too long/i.test(error.message)) {
    throw nonSerialisable();
  }
  throw error;
}

let groups = 0;
/** Remote objects CDP keeps for a result or an exception live in this group until released (no build-up). */
function release(id: number, objectGroup: string) {
  void send(id, "Runtime.releaseObjectGroup", { objectGroup }).catch(() => {});
}

/** Our own injected functions: results are plain JSON already, so CDP returns them by value directly. */
async function evaluate(id: number, expression: string, awaitPromise = true, timeoutMs?: number) {
  const objectGroup = "lair-eval-" + ++groups;
  const response = await send(id, "Runtime.evaluate",
    { expression, returnByValue: true, userGesture: true, awaitPromise, objectGroup }, timeoutMs).catch(byValueError);
  if (response.exceptionDetails || response.result?.objectId) release(id, objectGroup);
  throwException(response);
  return plainValue(response.result);
}

/** Page-side check run on the evaluated value: nested values must survive JSON as they are. */
function jsonCheck(this: unknown) {
  const open = new Set<object>();
  const ok = (v: unknown): boolean => {
    if (v === null || typeof v === "string" || typeof v === "boolean") return true;
    if (typeof v === "number") return Number.isFinite(v);
    if (typeof v !== "object" || open.has(v)) return false;
    const proto = Object.getPrototypeOf(v);
    const isArray = Array.isArray(v);
    if (!isArray && proto !== Object.prototype && proto !== null) return false;
    open.add(v);
    const fine = isArray ? v.every((item, i) => i in v && ok(item)) :
      Object.getOwnPropertySymbols(v).length === 0 && Object.keys(v).every(key => ok((v as Record<string, unknown>)[key]));
    open.delete(v);
    return fine;
  };
  return ok(this) ? [true, this] : [false];
}

/** page.evaluate: runs the caller's expression once, then checks the whole value before CDP converts it. */
async function evaluateStrict(id: number, expression: string, awaitPromise = true, timeoutMs?: number) {
  const objectGroup = "lair-eval-" + ++groups;
  try {
    const response = await send(id, "Runtime.evaluate",
      { expression, returnByValue: false, userGesture: true, awaitPromise, objectGroup }, timeoutMs);
    throwException(response);
    const result = response.result;
    if (!result.objectId) return plainValue(result);
    const checked = await send(id, "Runtime.callFunctionOn", {
      objectId: result.objectId, functionDeclaration: jsonCheck.toString(), returnByValue: true, objectGroup,
    }).catch(byValueError);
    if (checked.exceptionDetails || !Array.isArray(checked.result?.value) || checked.result.value[0] !== true) {
      throw nonSerialisable();
    }
    return checked.result.value[1];
  } finally { release(id, objectGroup); }
}

function throwException(response: Record<string, any>) {
  if (response.exceptionDetails) {
    const { lineNumber, columnNumber, exception, text } = response.exceptionDetails;
    const message = (exception?.description ?? text ?? "").slice(0, LIMITS.errorTextMaxChars);
    throw new BridgeError(E.cdpError, "Evaluation failed: " + message, {
      cdp: { lineNumber, columnNumber, type: exception?.type, className: exception?.className?.slice(0, LIMITS.errorTextMaxChars) },
    });
  }
}

function plainValue(result: Record<string, any>) {
  if (result.type === "undefined") return null;
  if (["function", "symbol", "bigint"].includes(result.type) || result.subtype === "node" ||
    result.unserializableValue !== undefined || !Object.hasOwn(result, "value")) throw nonSerialisable();
  return result.value;
}

export function invoke<A, R>(id: number, fn: (arg: A) => R, arg: A, timeoutMs?: number): Promise<R> {
  return evaluate(id, "(" + fn.toString() + ")(" + JSON.stringify(arg) + ")", true, timeoutMs);
}

type ElementAction = { ref?: string; action: string; clear?: boolean; files?: number; values?: string[];
  field?: FieldExpect; fieldMax?: [number, number]; fieldToken?: string };

function elementAction(p: ElementAction, gate?: (el: HTMLElement, p: ElementAction) => unknown) {
  function find(root: ShadowRoot | Document): HTMLElement | null {
    const el = root.querySelector<HTMLElement>('[data-lair-ref="' + CSS.escape(p.ref!) + '"]');
    if (el) return el;
    for (const host of Array.from(root.querySelectorAll("*"))) {
      if (host.shadowRoot) {
        const found = find(host.shadowRoot);
        if (found) return found;
      }
    }
    return null;
  }
  let el = p.ref === undefined ? document.activeElement as HTMLElement | null : find(document);
  while (p.ref === undefined && el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement as HTMLElement;
  if (!el) return null;
  if (gate) {
    const gated = gate(el, p);
    if (gated !== undefined) return gated as never;
  }
  // page.upload evaluates this by reference (not by value), so the element itself goes back as a CDP object.
  // localName, not instanceof: an input made in another same-origin frame and moved here is still a field.
  const field = (el.localName === "input" || el.localName === "textarea") && el.namespaceURI === "http://www.w3.org/1999/xhtml" ?
    el as HTMLInputElement : null;
  // A field without multiple takes only the first path, and webkitdirectory reads paths as folders: refuse those.
  // Attributes, not properties: Chrome reads the attributes, and a page can shadow the properties.
  if (p.action === "file") return (field?.type === "file" && !field.hasAttribute("webkitdirectory") &&
    (p.files === 1 || field.hasAttribute("multiple")) ? el : false) as never;
  if (p.action === "selectable" || p.action === "select") {
    const select = el.localName === "select" && el.namespaceURI === "http://www.w3.org/1999/xhtml" ? el as HTMLSelectElement : null;
    if (!select || select.matches(":disabled")) return false as never;
    if (p.action === "select") {
      const norm = (s: string) => s.replace(/\s+/g, " ").trim();
      // An option is named by its value, or by its shown text: label (the label attribute, else the text) or text.
      // :disabled covers an option inside a disabled optgroup too; a person cannot pick those. Linear in options + values.
      const options = Array.from(select.options).filter(option => !option.matches(":disabled"));
      let chosen: HTMLOptionElement[];
      if (select.multiple) {
        const values = new Set(p.values), texts = new Set(p.values!.map(norm));
        chosen = options.filter(option => values.has(option.value) || texts.has(norm(option.label)) || texts.has(norm(option.text)));
      } else {
        const byValue = new Map<string, HTMLOptionElement>(), byText = new Map<string, HTMLOptionElement>();
        for (const option of options) {
          if (!byValue.has(option.value)) byValue.set(option.value, option);
          for (const text of [norm(option.label), norm(option.text)]) if (!byText.has(text)) byText.set(text, option);
        }
        // The first value (in values order) that names an option.
        chosen = [];
        for (const value of p.values!) {
          const option = byValue.get(value) ?? byText.get(norm(value));
          if (option) { chosen = [option]; break; }
        }
      }
      if (!chosen.length) return { selected: [] } as never;
      const keep = new Set(chosen);
      let changed = false;
      if (select.multiple) {
        for (const option of options) {
          if (option.selected !== keep.has(option)) { option.selected = keep.has(option); changed = true; }
        }
      } else if (!chosen[0].selected) { chosen[0].selected = true; changed = true; }
      if (changed) {
        select.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return { selected: Array.from(select.selectedOptions, option => option.value) } as never;
    }
  }
  if (p.action === "center" || p.action === "selectable") el.scrollIntoView({ block: "center", inline: "center" });
  if (p.action === "type") {
    el.focus();
    if (p.clear && field) {
      field.select();
      // The prototype setter skips a value tracker on the element itself (React), so the input event reads as a change.
      Object.getOwnPropertyDescriptor((field.localName === "input" ? HTMLInputElement : HTMLTextAreaElement).prototype, "value")!.set!.call(el, "");
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    } else if (p.clear && el.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      document.execCommand("delete");
    }
  }
  const rect = el.getBoundingClientRect();
  // A hidden element (a file input behind a styled button) has no spot of its own; a mouse event there hits something else.
  if (p.action === "center" && (!rect.width || !rect.height || !el.checkVisibility({ checkVisibilityCSS: true }))) return false as never;
  return {
    x: rect.x + rect.width / 2, y: rect.y + rect.height / 2,
    box: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
  };
}

/**
 * PROTOCOL 2.5 expectField, run in the page by elementAction right after it finds the element and before it changes
 * anything. Only sent along when Lair gave expectField. Returns undefined when the action may go on. The first check
 * ("type", "selectable") tags the element with the request's token (kept next to other requests' tokens, so overlapping
 * requests on one element do not undo each other); the second ("field", "select") needs that very node and takes the
 * token off: a replacement, even a clone carrying the same ref, gives null (ref_not_found). This guards against a page
 * that changes under the action, not one that forges the tag on purpose (such a page can move the input afterwards anyway). Values follow PageRead (collectPage + autocompleteHint), "" when absent.
 */
function fieldGate(el: HTMLElement, p: ElementAction): unknown {
  const mark = Symbol.for("lair-bridge-field");
  const tagged = el as HTMLElement & Record<symbol, unknown>;
  const tokens = typeof tagged[mark] === "string" ? tagged[mark] as string : "";
  const token = " " + p.fieldToken;
  const second = p.action === "field" || p.action === "select";
  const seen = tokens.includes(token);
  if (second && seen) tagged[mark] = tokens.replace(token, "");
  if (second && p.ref !== undefined && !seen) return null;
  const [rawMax, max] = p.fieldMax!;
  let auto = (el.getAttribute("autocomplete") ?? "").trim().slice(0, rawMax).replace(/\s+/g, " ").trim().toLowerCase();
  if (auto.length > max) {
    auto = auto.slice(0, /[\ud800-\udbff]/.test(auto[max - 1]) && /[\udc00-\udfff]/.test(auto[max]) ? max - 1 : max).trimEnd();
  }
  const type: unknown = (el as HTMLInputElement).type;
  const now = { type: el.localName === "input" && typeof type === "string" ? type.toLowerCase() : "", autocomplete: auto };
  // "field" (page.type, right before the text goes in): focus must still be on the ref element or inside it, or
  // without a ref on the element the first check saw. nodeType, not instanceof: nodes moved in from another frame count too.
  let focusMoved = false;
  if (p.action === "field" && p.ref === undefined) focusMoved = !seen;
  else if (p.action === "field") {
    let node: Node | null = document.activeElement;
    while (node?.nodeType === 1 && (node as Element).shadowRoot?.activeElement) node = (node as Element).shadowRoot!.activeElement;
    while (node && node !== el) node = node.parentNode ?? (node.nodeType === 11 ? (node as ShadowRoot).host ?? null : null);
    focusMoved = node !== el;
  }
  if (focusMoved || (p.field!.type !== undefined && p.field!.type !== now.type) ||
    (p.field!.autocomplete !== undefined && p.field!.autocomplete !== now.autocomplete)) {
    return { changed: { ...now, ...(focusMoved && { focusMoved: true }) } };
  }
  if (!second) tagged[mark] = tokens + token;
  return p.action === "field" ? true : undefined;
}

/** elementAction, with fieldGate only when the call carries an expectation (no extra script otherwise). */
function invokeElement<R>(id: number, p: ElementAction): Promise<R> {
  return evaluate(id, "(" + elementAction.toString() + ")(" + JSON.stringify(p) + (p.field ? "," + fieldGate.toString() : "") + ")");
}

/** PROTOCOL 2.5 expectField: the normalised expectation for elementAction, or nothing when no field is given (no cost). */
function fieldParams(p: Params): Pick<ElementAction, "field" | "fieldMax" | "fieldToken"> {
  const field = fieldExpectation(p.expectField);
  return field ? { field, fieldMax: [LIMITS.readElementTextMax, LIMITS.nameMaxChars], fieldToken: crypto.randomUUID() } : {};
}

/** An expectField mismatch (fieldGate's { changed }) becomes field_changed; page values are cut for the error (AGENTS.md security). */
function fieldCheck(result: unknown) {
  if (result && typeof result === "object" && "changed" in result) {
    const data = Object.fromEntries(Object.entries((result as { changed: Record<string, unknown> }).changed)
      .map(([key, value]) => [key, typeof value === "string" ? value.slice(0, LIMITS.errorTextMaxChars) : value]));
    throw new BridgeError(E.fieldChanged, "Field changed before the action", data);
  }
}

/** page.type without a ref and with expectField, when there is no focused element to check. */
function noField(focusMoved: boolean) {
  return new BridgeError(E.fieldChanged, "No focused field", { type: "", autocomplete: "", ...(focusMoved && { focusMoved: true }) });
}

/**
 * Vivaldi hosts each tab in a guest view that drops CDP key and text input until it has seen a mouse press. A press
 * with no button gives it that focus without a click on the page (no mousedown or click reaches page scripts).
 * Other browsers and a page that already has focus are left alone.
 */
async function keyboardFocus(tabId: number, at: PointerTarget | null | undefined) {
  if ((await detectBrowser()).name !== "vivaldi" || await evaluate(tabId, "document.hasFocus()")) return;
  const point = { x: at?.x ?? 1, y: at?.y ?? 1, button: "none", buttons: 0, clickCount: 0 };
  await send(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", ...point });
  await send(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", ...point });
}

async function position(p: Params): Promise<PointerTarget> {
  if (p.ref === undefined) {
    if (p.x !== undefined && p.y !== undefined) return { x: p.x, y: p.y };
    throw new BridgeError(E.badParams, "Expected ref or x and y");
  }
  const point = await invoke(p.tabId, elementAction, { ref: p.ref, action: "center" }) as PointerTarget | false | null;
  if (point === false) throw new BridgeError(E.badParams, "Element is hidden");
  if (!point) throw new BridgeError(E.refNotFound, p.ref.slice(0, LIMITS.errorTextMaxChars));
  return point;
}

/** page.upload (PROTOCOL 2.5): the ref's input[type=file] as a CDP object, files set by DOM.setFileInputFiles. */
async function upload({ tabId, ref, files }: Params) {
  // An empty list would be a no-op in Chrome (the old selection stays), so it is refused (PROTOCOL 2.5).
  if (!files.length) throw new BridgeError(E.badParams, "Expected at least one file");
  const objectGroup = "lair-eval-" + ++groups;
  try {
    const response = await send(tabId, "Runtime.evaluate", {
      expression: "(" + elementAction.toString() + ")(" + JSON.stringify({ ref, action: "file", files: files.length }) + ")", returnByValue: false, objectGroup,
    });
    throwException(response);
    const { objectId, value } = response.result;
    if (!objectId) {
      if (value === false) throw new BridgeError(E.badParams, "Element is not a file input that takes these files");
      throw new BridgeError(E.refNotFound, ref.slice(0, LIMITS.errorTextMaxChars));
    }
    await send(tabId, "DOM.setFileInputFiles", { files, objectId });
    return {};
  } finally { release(tabId, objectGroup); }
}

async function signals(tabId: number) {
  const dom = await invoke(tabId, collectSignals, LIMITS.signalsTextSample);
  return buildSignals(dom, network(tabId));
}

async function navigate({ tabId, url, waitUntil = "load", timeoutMs = LIMITS.requestTimeoutMs }: Params) {
  let off: (() => void) | undefined;
  try {
    return await withDeadline(timeoutMs, async remaining => {
      await ensureAttached(tabId);
      if (!remaining()) throw pageTimeout();
      let result: Navigation | undefined;
      const earlyEvents = new Set<string>();
      let resolve!: () => void;
      const loaded = new Promise<void>(done => { resolve = done; });
      if (waitUntil !== "none") {
        const name = waitUntil === "load" ? "load" : "DOMContentLoaded";
        const unsubscribe = onEvent((id, method, event) => {
          if (id !== tabId || method !== "Page.lifecycleEvent" || event.name !== name) return;
          if (!result) earlyEvents.add(JSON.stringify([event.frameId, event.loaderId]));
          else if (event.loaderId === result.loaderId && event.frameId === result.frameId) resolve();
        });
        off = () => { unsubscribe(); resolve(); };
      }
      result = await send<Navigation>(tabId, "Page.navigate", { url }, remaining());
      if (result.errorText) {
        throw new BridgeError(E.navigationFailed, result.errorText.slice(0, LIMITS.errorTextMaxChars));
      }
      if (result.loaderId && waitUntil !== "none" && !earlyEvents.has(JSON.stringify([result.frameId, result.loaderId]))) {
        await untilDialog(tabId, loaded);
      }
      if (!remaining()) throw pageTimeout();
      const net = network(tabId, result.loaderId);
      // A new document reports its loaderId; a same-document navigation keeps the current one.
      const documentId = result.loaderId ?? await knownDocument(tabId, remaining());
      return { url: result.loaderId ? net.finalUrl ?? url : url, status: net.status, documentId };
    });
  } finally { off?.(); }
}

/** PROTOCOL 2.5 documentId: the main frame's current loaderId (same across pushState and #hash). */
async function currentDocument(tabId: number, timeoutMs?: number) {
  const { frameTree: { frame } } = await send(tabId, "Page.getFrameTree", {}, timeoutMs);
  return { url: frame.url + (frame.urlFragment ?? ""), documentId: String(frame.loaderId ?? "") };
}

/** documentId for results (read, screenshot): the cached main-frame loaderId, falling back to one CDP call. */
async function knownDocument(tabId: number, timeoutMs?: number) {
  return cachedDocument(tabId) ?? (await currentDocument(tabId, timeoutMs)).documentId;
}

/** PROTOCOL 2.5 execution-time check (always a fresh CDP read). No CDP call unless Lair sent expectOrigin or expectDocumentId. */
async function checkDocument(p: Params) {
  if (p.expectOrigin === undefined && p.expectDocumentId === undefined) return;
  const mismatch = documentMismatch(p, await currentDocument(p.tabId));
  if (mismatch) throw new BridgeError(E.documentChanged, "Document changed before the action", mismatch);
}

async function history(tabId: number, offset: number) {
  const result = await send(tabId, "Page.getNavigationHistory");
  const entry = result.entries[result.currentIndex + offset];
  if (entry) await send(tabId, "Page.navigateToHistoryEntry", { entryId: entry.id });
  return {};
}

export function pageMethods(pointer: Pointer): Handlers["methods"] {
  return {
    [M.pageNavigate]: navigate,
    [M.pageBack]: p => history(p.tabId, -1),
    [M.pageForward]: p => history(p.tabId, 1),
    [M.pageReload]: async p => { await send(p.tabId, "Page.reload"); return {}; },
    [M.pageSignals]: p => signals(p.tabId),
    [M.pageRead]: async ({ tabId, includeHidden = false, maxChars = LIMITS.readMaxChars }) => {
      const options = { includeHidden, maxElements: LIMITS.readMaxElements, maxElementText: LIMITS.readElementTextMax };
      const documentId = await knownDocument(tabId);
      const { raw, dom } = await evaluate(tabId, `(() => {
        const raw = (${collectPage.toString()})(${JSON.stringify(options)});
        const dom = (${collectSignals.toString()})(${LIMITS.signalsTextSample}, ${includeHidden ? "undefined" : "raw.text"});
        return { raw, dom };
      })()`);
      const facts = buildSignals(dom, network(tabId));
      return { ...buildPageRead(raw, { includeHidden, maxChars }, facts, facts.status), documentId };
    },
    [M.pageScreenshot]: async ({ tabId, format = DEFAULTS.screenshot.format, quality = DEFAULTS.screenshot.quality, fullPage = false,
      maxWidth = DEFAULTS.screenshot.maxWidth }) => {
      const { cssVisualViewport, cssContentSize, visualViewport } = await send(tabId, "Page.getLayoutMetrics");
      const { pageX: x, pageY: y, clientWidth: viewportWidth, clientHeight: viewportHeight } = cssVisualViewport;
      const { params, width, height } = screenshotPlan({ format, quality, fullPage, maxWidth,
        viewport: { x, y, width: viewportWidth, height: viewportHeight }, content: cssContentSize,
        deviceScale: visualViewport.clientWidth / viewportWidth });
      const documentId = await knownDocument(tabId);
      await pointer.hideForShot(tabId);
      const { data } = await send(tabId, "Page.captureScreenshot", params);
      return { data, format, width, height, documentId };
    },
    [M.pageEvaluate]: async p => {
      await checkDocument(p);
      return { value: await evaluateStrict(p.tabId, p.expression, p.awaitPromise, p.timeoutMs) };
    },
    [M.pageClick]: async p => {
      await checkDocument(p);
      const target = await position(p);
      await pointer.before(p.tabId, "click", target, p.ref, true);
      await checkDocument(p);
      const { x, y } = target;
      for (const event of clickEvents(x, y, p.button ?? "left", p.clickCount ?? 1)) await send(p.tabId, "Input.dispatchMouseEvent", event);
      return {};
    },
    [M.pageHover]: async p => {
      await checkDocument(p);
      const target = await position(p);
      await pointer.before(p.tabId, "move", target, p.ref, true);
      await checkDocument(p);
      await send(p.tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: target.x, y: target.y, button: "none", buttons: 0 });
      return {};
    },
    [M.pageScroll]: async p => {
      await checkDocument(p);
      const target: PointerTarget = p.ref !== undefined ? await position(p) : await evaluate(p.tabId, "({x:innerWidth/2,y:innerHeight/2})");
      await pointer.before(p.tabId, "scroll", target, p.ref);
      await checkDocument(p);
      const point = { x: target.x, y: target.y };
      if (p.dx || p.dy) await send(p.tabId, "Input.dispatchMouseEvent", { type: "mouseWheel", ...point, deltaX: p.dx ?? 0, deltaY: p.dy ?? 0 });
      return {};
    },
    [M.pageType]: async p => {
      await checkDocument(p);
      const field = fieldParams(p);
      const target = await invokeElement<PointerTarget | null>(p.tabId, { ref: p.ref, action: "type", clear: p.clear, ...field });
      if (p.ref !== undefined && !target) throw new BridgeError(E.refNotFound, p.ref.slice(0, LIMITS.errorTextMaxChars));
      if (field.field && !target) throw noField(false);
      fieldCheck(target);
      if (target) await pointer.before(p.tabId, "type", target, p.ref);
      await keyboardFocus(p.tabId, target);
      // Re-check after clearing, the pointer move and the focus press; an earlier clear is not undone (PROTOCOL 2.5).
      await checkDocument(p);
      if (field.field) {
        const still = await invokeElement(p.tabId, { ref: p.ref, action: "field", ...field });
        if (p.ref !== undefined && still === null) throw new BridgeError(E.refNotFound, p.ref.slice(0, LIMITS.errorTextMaxChars));
        if (still === null) throw noField(true);
        fieldCheck(still);
      }
      await send(p.tabId, "Input.insertText", { text: p.text });
      return {};
    },
    [M.pageUpload]: async p => {
      await checkDocument(p);
      return upload(p);
    },
    [M.pageSelect]: async p => {
      if (!p.values.length) throw new BridgeError(E.badParams, "Expected at least one value");
      await checkDocument(p);
      const notSelect = () => new BridgeError(E.badParams, "Element is not an enabled select");
      const field = fieldParams(p);
      const target = await invokeElement<PointerTarget | false | null>(p.tabId, { ref: p.ref, action: "selectable", ...field });
      if (target === null) throw new BridgeError(E.refNotFound, p.ref.slice(0, LIMITS.errorTextMaxChars));
      fieldCheck(target);
      if (target === false) throw notSelect();
      await pointer.before(p.tabId, "click", target, p.ref, true);
      await checkDocument(p);
      const result = await invokeElement<{ selected: string[] } | false | null>(p.tabId, { ref: p.ref, action: "select", values: p.values, ...field });
      if (result === null) throw new BridgeError(E.refNotFound, p.ref.slice(0, LIMITS.errorTextMaxChars));
      fieldCheck(result);
      if (result === false) throw notSelect();
      return { selected: result.selected };
    },
    [M.pagePress]: async p => {
      await checkDocument(p);
      const { os } = await chrome.runtime.getPlatformInfo();
      const target = await invoke(p.tabId, elementAction, { action: "locate" });
      if (target) await pointer.before(p.tabId, "press", target);
      await keyboardFocus(p.tabId, target);
      await checkDocument(p);
      for (const event of pressEvents(p.key, p.modifiers, os === "mac")) await send(p.tabId, "Input.dispatchKeyEvent", event);
      return {};
    },
    [M.pageWait]: async p => {
      const timeoutMs = p.timeoutMs ?? LIMITS.waitTimeoutMs;
      if (p.ms === undefined && p.text === undefined && p.ref === undefined) {
        throw new BridgeError(E.badParams, "Expected ms, text or ref");
      }
      try {
        return await withDeadline(timeoutMs, async remaining => {
          await ensureAttached(p.tabId);
          if (p.ms !== undefined) {
            const timeLeft = remaining();
            let timer: ReturnType<typeof setTimeout> | undefined;
            // A dialog ends the wait early; the timer goes with it.
            try { await untilDialog(p.tabId, new Promise<void>(resolve => { timer = setTimeout(resolve, Math.min(p.ms, timeLeft)); })); }
            finally { clearTimeout(timer); }
            return { matched: p.ms < timeLeft && remaining() > 0 };
          }
          while (remaining() > 0) {
            const match = p.ref !== undefined ? await invoke(p.tabId, elementAction, { ref: p.ref, action: "exists" }, remaining()) :
              await evaluate(p.tabId, "(document.body?.innerText ?? '').includes(" + JSON.stringify(p.text) + ")", true, remaining());
            if (match) return { matched: remaining() > 0 };
            await sleep(Math.min(LIMITS.waitPollMs, remaining()));
          }
          return { matched: false };
        });
      } catch (error) {
        if (error instanceof BridgeError && error.code === E.timeout) return { matched: false };
        throw error;
      }
    },
  };
}
