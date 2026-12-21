// Toolbar popup: connection status + tabs Lair holds. Plain DOM.

import { LIMITS, M, POPUP, STORE } from "../protocol";
import type { ConnState, ShareFailure } from "../protocol";
import { tabUrl } from "../compute/misc";

const RELEASES_URL = "https://lair.one/#install";
const t = (key: string, subs?: string | string[]): string => chrome.i18n.getMessage(key, subs) || key;

const STATUS_KEYS: Record<ConnState, string> = {
  connected: "statusConnected",
  app_not_running: "statusAppNotRunning",
  host_missing: "statusHostMissing",
  update_needed: "statusUpdateNeeded",
  connecting: "statusConnecting",
  disconnected: "statusDisconnected",
};

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function renderStatus(status: ConnState, detail: { need?: number }): void {
  $("dot").className = `dot ${status}`;
  const key = STATUS_KEYS[status] ?? STATUS_KEYS.disconnected;
  $("statusText").textContent = status === "update_needed" ? t(key, String(detail.need ?? "?")) : t(key);
  $("hint").hidden = status !== "host_missing";
}

function host(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

function renderRow(tab: chrome.tabs.Tab, owned: boolean, attached: boolean): HTMLElement {
  const row = el("button", "row");
  row.type = "button";
  const icon = el("img", "fav");
  if (tab.favIconUrl) icon.src = tab.favIconUrl;
  else icon.style.visibility = "hidden";
  icon.alt = "";
  icon.addEventListener("error", () => (icon.style.visibility = "hidden"));

  const text = el("div", "text");
  text.append(el("div", "title", tab.title || tabUrl(tab)), el("div", "host", host(tabUrl(tab))));

  const badges = el("div", "badges");
  if (owned) badges.append(el("span", "badge", t("badgeLair")));
  if (attached) badges.append(el("span", "badge alt", t("badgeAttached")));

  row.append(icon, text, badges);
  row.addEventListener("click", () => {
    if (tab.id === undefined) return;
    void chrome.tabs.update(tab.id, { active: true });
    void chrome.windows.update(tab.windowId, { focused: true });
    window.close();
  });
  if (!attached || tab.id === undefined) return row;
  // Letting go of the tab is the same as the debugging bar's Cancel; the list redraws from storage when it is done.
  const item = el("div", "item");
  const stop = el("button", "stop", t("disconnect"));
  stop.type = "button";
  stop.title = t("disconnectTitle");
  stop.addEventListener("click", () => {
    stop.disabled = true;
    void chrome.runtime.sendMessage({ method: POPUP.stopTab, tabId: tab.id }).catch(() => undefined)
      .then((answer: { ok?: boolean } | undefined) => { if (!answer?.ok) stop.disabled = false; });
  });
  item.append(row, stop);
  return item;
}

async function renderTabs(owned: number[], attached: number[]): Promise<void> {
  const ids = [...new Set([...owned, ...attached])];
  const tabs = await Promise.all(ids.map((id) => chrome.tabs.get(id).catch(() => null)));
  const list = $("tabs");
  list.replaceChildren();
  let n = 0;
  tabs.forEach((tab, i) => {
    if (!tab) return;
    n++;
    list.append(renderRow(tab, owned.includes(ids[i]), attached.includes(ids[i])));
  });
  $("empty").hidden = n > 0;
}

async function refresh(): Promise<void> {
  const s = await chrome.storage.session.get([STORE.status, STORE.statusDetail, STORE.ownedTabs, STORE.attachedTabs]);
  renderStatus((s[STORE.status] as ConnState) ?? "connecting", s[STORE.statusDetail] ?? {});
  await renderTabs((s[STORE.ownedTabs] as number[]) ?? [], (s[STORE.attachedTabs] as number[]) ?? []);
}

const SHARE_TEXT: Record<ShareFailure, string> = {
  not_connected: "shareNotConnected",
  unsupported: "shareUnsupported",
  empty: "shareEmpty",
  old_lair: "shareOldLair",
  not_ready: "shareNotReady",
  failed: "shareFailed",
};

/** PROTOCOL 2.9: "Send this page" for the active web tab, and why the last menu or shortcut share failed. */
async function share(): Promise<void> {
  const result = $("shareResult");
  const last = (await chrome.storage.session.get(STORE.shareFailure))[STORE.shareFailure] as
    { reason: ShareFailure; at: number } | undefined;
  if (last) {
    if (Date.now() - last.at < LIMITS.shareFailureShowMs) result.textContent = t(SHARE_TEXT[last.reason] ?? "shareFailed");
    void chrome.storage.session.remove(STORE.shareFailure); // the service worker takes the "!" badge off (badge.ts)
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const button = $<HTMLButtonElement>("sharePage");
  button.textContent = t("sharePage");
  button.hidden = !(tab?.id !== undefined && /^https?:/i.test(tab ? tabUrl(tab) : ""));
  $("share").hidden = button.hidden && !result.textContent;
  button.onclick = async () => {
    button.disabled = true;
    result.textContent = "";
    const answer = await chrome.runtime.sendMessage({ method: M.share, kind: "page", tabId: tab!.id })
      .catch(() => undefined) as { ok?: boolean; reason?: ShareFailure } | undefined;
    result.textContent = t(answer?.ok ? "shareSent" : SHARE_TEXT[answer?.reason ?? "failed"] ?? "shareFailed");
    button.disabled = false;
  };
}

function init(): void {
  void share();
  $("tabsHeading").textContent = t("tabsHeading");
  $("empty").textContent = t("tabsEmpty");
  const link = $<HTMLAnchorElement>("download");
  link.textContent = t("downloadLink");
  link.href = RELEASES_URL;
  link.addEventListener("click", (e) => {
    e.preventDefault();
    void chrome.tabs.create({ url: RELEASES_URL });
  });
  document.documentElement.lang = chrome.i18n.getUILanguage();

  const changed = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area !== "session") return;
    void refresh();
  };
  chrome.storage.onChanged.addListener(changed);
  window.addEventListener("pagehide", () => chrome.storage.onChanged.removeListener(changed), { once: true });
  void refresh();
}

init();
