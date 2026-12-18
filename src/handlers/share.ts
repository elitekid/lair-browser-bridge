// PROTOCOL 2.9 "send to a Lair conversation": context menu, keyboard command and popup button.

import type { Share, ShareFailure, ShareKind } from "../protocol";
import { BridgeError, E, LIMITS, M, STORE } from "../protocol";
import { borrow, send } from "../cdp";
import { cleanUrl, imagePlan, oneLine, sniffImage, tidyMarkdown } from "../compute/share";
import { collectSelection, fetchImage, imageAlt, linkText } from "../injected/collectShare";
import { invoke } from "./page";

type Request = (method: string, params: object, timeoutMs: number) => Promise<unknown>;
/** What to send; from the popup this comes as a runtime message { method: "share", kind, tabId }. */
export type ShareAsk = { kind: ShareKind; tabId: number; frameId?: number; srcUrl?: string; linkUrl?: string;
  selectionText?: string; editable?: boolean; fromCommand?: boolean };

class ShareFail extends Error {
  constructor(readonly reason: ShareFailure) { super(reason); }
}

const MENU = { selection: "share-selection", image: "share-image", link: "share-link", page: "share-page",
  screenshot: "share-screenshot" } as const satisfies Record<ShareKind, string>;
const COMMAND = "share";
const WEB = ["http://*/*", "https://*/*"];
const isWeb = (url: string | undefined) => /^https?:/i.test(url ?? "");

function createMenus() {
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    type Contexts = NonNullable<chrome.contextMenus.CreateProperties["contexts"]>;
    const add = (id: string, title: string, contexts: Contexts) =>
      chrome.contextMenus.create({ id, title: chrome.i18n.getMessage(title), contexts, documentUrlPatterns: WEB },
        () => void chrome.runtime.lastError);
    add(MENU.selection, "menuShareSelection", ["selection"]);
    add(MENU.image, "menuShareImage", ["image"]);
    add(MENU.link, "menuShareLink", ["link"]);
    add(MENU.page, "menuSharePage", ["page", "selection", "link", "image"]);
    add(MENU.screenshot, "menuShareScreenshot", ["page", "selection", "link", "image"]);
  });
}

async function toBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

async function fromBase64(data: string, mime = "application/octet-stream"): Promise<Blob> {
  if (data.length * 0.75 > LIMITS.shareImageFetchMaxBytes) throw new ShareFail("failed");
  return (await fetch(`data:${mime};base64,${data}`)).blob();
}

/** PROTOCOL 2.9 image rules: kept as is when small enough and a known type, otherwise drawn again (scaled). */
async function shapeImage(blob: Blob, base64?: string): Promise<NonNullable<Share["image"]>> {
  const type = sniffImage(Array.from(new Uint8Array(await blob.slice(0, 12).arrayBuffer())));
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(blob); } catch { throw new ShareFail("unsupported"); }
  try {
    const plan = imagePlan(bitmap.width, bitmap.height, type);
    const fits = (bytes: number) => Math.ceil(bytes / 3) * 4 <= LIMITS.shareImageMaxBase64;
    if (type && !plan.encode && fits(blob.size)) {
      return { mime: type, data: base64 ?? await toBase64(blob), width: plan.width, height: plan.height };
    }
    const canvas = new OffscreenCanvas(plan.width, plan.height);
    const context = canvas.getContext("2d");
    if (!context) throw new ShareFail("failed");
    const jpeg = (quality: number) => {
      context.globalCompositeOperation = "destination-over"; // jpeg has no transparency: white behind
      context.fillStyle = "#fff";
      context.fillRect(0, 0, plan.width, plan.height);
      return canvas.convertToBlob({ type: "image/jpeg", quality });
    };
    context.drawImage(bitmap, 0, 0, plan.width, plan.height);
    // An original over the limit goes to jpeg 0.85 straight away (PROTOCOL 2.9), as does a redrawn file over it.
    let out = !fits(blob.size) ? await jpeg(0.85) :
      (plan.encode ?? type) === "image/jpeg" ? await jpeg(0.92) : await canvas.convertToBlob({ type: "image/png" });
    for (const quality of [0.85, 0.7]) if (!fits(out.size)) out = await jpeg(quality);
    if (!fits(out.size)) throw new ShareFail("failed");
    return { mime: out.type, data: await toBase64(out), width: plan.width, height: plan.height };
  } finally { bitmap.close(); }
}

/** The bytes the page already has (CDP resource cache), else a fetch with the page's own rights. */
async function readImage(tabId: number, src: string, own: boolean): Promise<{ blob: Blob; base64?: string }> {
  if (/^data:/i.test(src)) {
    if (src.length * 0.75 > LIMITS.shareImageFetchMaxBytes) throw new ShareFail("failed");
    return { blob: await (await fetch(src)).blob() };
  }
  try {
    if (own) await send(tabId, "Page.enable");
    const tree = await send(tabId, "Page.getFrameTree");
    const content = await send(tabId, "Page.getResourceContent", { frameId: tree.frameTree.frame.id, url: src });
    if (content.base64Encoded && typeof content.content === "string" && content.content) {
      return { blob: await fromBase64(content.content), base64: content.content };
    }
  } catch (error) {
    if (error instanceof ShareFail) throw error;
    // not in the page's cache: read it again below
  }
  const url = await invoke(tabId, fetchImage, { src, maxBytes: LIMITS.shareImageFetchMaxBytes });
  if (!url) throw new ShareFail("failed");
  return { blob: await (await fetch(url)).blob() };
}

async function collect(ask: ShareAsk, tab: chrome.tabs.Tab): Promise<Share> {
  const base: Share = { kind: ask.kind, tabId: ask.tabId, url: cleanUrl(tab.url ?? ""), title: tab.title ?? "" };
  const mainFrame = !ask.frameId;
  switch (ask.kind) {
    case "page": return base;
    case "selection": {
      const page = mainFrame ? await borrow(ask.tabId, () =>
        invoke(ask.tabId, collectSelection, { maxChars: LIMITS.shareTextMaxChars })) : { markdown: "", heading: "", truncated: false };
      let { markdown, truncated } = tidyMarkdown(page.markdown);
      // Text the page reader already left out counts too, even when the cut fell on spaces tidyMarkdown drops.
      truncated ||= page.truncated;
      // The browser's plain selection text only for a subframe the page reader cannot reach, never for a text field
      // (in the main frame an empty result means the selection was in a field or hidden).
      if (!markdown && !mainFrame && !ask.editable && ask.selectionText) ({ markdown, truncated } = tidyMarkdown(ask.selectionText));
      if (!markdown) {
        if (ask.fromCommand) return { ...base, kind: "page" };
        throw new ShareFail("empty");
      }
      const heading = oneLine(page.heading, LIMITS.shareHeadingMaxChars);
      return { ...base, markdown, ...(heading && { heading }), ...(truncated && { truncated }) };
    }
    case "link": {
      const url = ask.linkUrl;
      if (!url) throw new ShareFail("empty");
      const text = mainFrame && !ask.editable ? await borrow(ask.tabId, () =>
        invoke(ask.tabId, linkText, { url, maxChars: LIMITS.shareLinkTextMaxChars })).catch(() => "") : "";
      // Text the browser reports as selected is a field's value when the click was in an editable field.
      const selected = ask.editable ? "" : ask.selectionText ?? "";
      return { ...base, link: { url: cleanUrl(url), text: oneLine(text || selected, LIMITS.shareLinkTextMaxChars) } };
    }
    case "image": {
      const src = ask.srcUrl;
      if (!src) throw new ShareFail("empty");
      return borrow(ask.tabId, async own => {
        const { blob, base64 } = await readImage(ask.tabId, src, own);
        const image = await shapeImage(blob, base64);
        const alt = mainFrame ? oneLine(await invoke(ask.tabId, imageAlt, { src }).catch(() => ""), LIMITS.shareLinkTextMaxChars) : "";
        return { ...base, image: { ...image, ...(alt && { alt }), ...(!/^data:/i.test(src) && { src: cleanUrl(src) }) } };
      });
    }
    case "screenshot": {
      return borrow(ask.tabId, async () => {
        const shot = await send(ask.tabId, "Page.captureScreenshot", { format: "png" });
        return { ...base, image: await shapeImage(await fromBase64(shot.data, "image/png"), shot.data) };
      });
    }
  }
}

function failureOf(error: unknown): ShareFailure {
  if (error instanceof ShareFail) return error.reason;
  // Codes only (PROTOCOL 2.9): the message Lair sends is never read.
  if (error instanceof BridgeError && error.code === E.unknownMethod) return "old_lair";
  return "failed"; // share_failed, timeout and anything else
}

/** PROTOCOL 2.9. connected: whether Lair answered hello on this link; request: an extension -> Lair request. */
export function installShare(connected: () => boolean, request: Request) {
  let badgeTimer: ReturnType<typeof setTimeout> | undefined;
  const badge = (text: string, ms?: number) => {
    clearTimeout(badgeTimer);
    badgeTimer = undefined;
    void chrome.action.setBadgeText({ text }).catch(() => {});
    if (ms) badgeTimer = setTimeout(() => {
      badgeTimer = undefined;
      void chrome.action.setBadgeText({ text: "" }).catch(() => {});
    }, ms);
  };

  async function share(ask: ShareAsk): Promise<ShareFailure | null> {
    try {
      if (!connected()) throw new ShareFail("not_connected");
      const tab = await chrome.tabs.get(ask.tabId).catch(() => undefined);
      if (!tab || !isWeb(tab.url)) throw new ShareFail("unsupported");
      const payload = await collect(ask, tab);
      try {
        await request(M.share, payload, LIMITS.shareTimeoutMs);
      } catch (error) {
        if (error instanceof BridgeError && error.code === E.notAttached) throw new ShareFail("not_connected");
        throw error;
      }
      return null;
    } catch (error) {
      const reason = failureOf(error);
      if (reason === "failed") console.warn("[lair-bridge] share failed", ask.kind, String(error).slice(0, LIMITS.errorTextMaxChars));
      return reason;
    }
  }

  /** Menu and command: show the outcome on the toolbar (the popup explains a failure). */
  async function shareAndShow(ask: ShareAsk) {
    const reason = await share(ask);
    if (!reason) {
      await chrome.storage.session.remove(STORE.shareFailure).catch(() => {});
      badge("OK", LIMITS.shareBadgeMs);
      return;
    }
    await chrome.storage.session.set({ [STORE.shareFailure]: { reason, at: Date.now() } }).catch(() => {});
    badge("!");
    await chrome.action.openPopup().catch(() => {}); // not every browser lets an extension open it; the badge stays
  }

  chrome.runtime.onInstalled.addListener(createMenus);
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    const kind = (Object.keys(MENU) as ShareKind[]).find(key => MENU[key] === info.menuItemId);
    if (!kind || tab?.id === undefined || tab.id < 0) return;
    void shareAndShow({ kind, tabId: tab.id, frameId: info.frameId, srcUrl: info.srcUrl, linkUrl: info.linkUrl,
      selectionText: info.selectionText, editable: info.editable });
  });
  chrome.commands.onCommand.addListener((command, tab) => {
    if (command !== COMMAND || tab?.id === undefined || tab.id < 0) return;
    void shareAndShow({ kind: "selection", tabId: tab.id, fromCommand: true });
  });
  // The popup (an extension page; no content script or outside page can send here) asks to send the page.
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL("")) || message?.method !== M.share) return;
    const kind = message.kind as ShareKind;
    if (!(kind in MENU) || typeof message.tabId !== "number") return;
    void share({ kind, tabId: message.tabId, srcUrl: message.srcUrl, linkUrl: message.linkUrl,
      selectionText: message.selectionText }).then(reason => {
      if (!reason) { badge(""); void chrome.storage.session.remove(STORE.shareFailure).catch(() => {}); }
      reply(reason ? { ok: false, reason } : { ok: true });
    });
    return true;
  });
}
