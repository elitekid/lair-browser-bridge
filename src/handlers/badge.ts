// PROTOCOL 3: the toolbar badge. A tab Lair holds (STORE.attachedTabs, the popup's "attached") gets its own badge
// and tooltip, since not every browser shows the debugging bar (Vivaldi 8.3 on Windows does not). A share's outcome
// (PROTOCOL 2.9) is the global badge; an attached tab's own badge would hide it, so while it shows those tabs show it
// too and go back to their own badge when it ends. The only place that writes chrome.action badges and titles.

import { LIMITS, STORE } from "../protocol";

/** sent: shown for LIMITS.shareBadgeMs; failed: until the popup shows why (it removes STORE.shareFailure). */
export type ShareBadge = "sent" | "failed" | null;
const SHARE_TEXT = { sent: "OK", failed: "!" } as const;
const COLOR = { attached: "#1a73e8", share: "#d93025" } as const;

let attached = new Set<number>();
let share: ShareBadge = null;
let shareTimer: ReturnType<typeof setTimeout> | undefined;
let installed = false;
const ignore = () => {};

function paint(tabId: number) {
  const action = chrome.action;
  if (!attached.has(tabId)) {
    // No text or color for the tab: it shows the global badge (a share's outcome or nothing) again. A closed tab just
    // fails. A tab's own color cannot be unset, so it gets the global one. If a browser refuses text-less, write it.
    void action.setBadgeBackgroundColor({ tabId, color: COLOR.share }).catch(ignore);
    void action.setBadgeText({ tabId }).catch(() => action.setBadgeText({ tabId, text: share ? SHARE_TEXT[share] : "" }).catch(ignore));
    void action.setTitle({ tabId, title: chrome.i18n.getMessage("extName") }).catch(ignore);
    return;
  }
  void action.setBadgeBackgroundColor({ tabId, color: share ? COLOR.share : COLOR.attached }).catch(ignore);
  void action.setBadgeText({ tabId, text: share ? SHARE_TEXT[share] : chrome.i18n.getMessage("actionBadgeAttached") }).catch(ignore);
  void action.setTitle({ tabId, title: chrome.i18n.getMessage("actionTitleAttached") }).catch(ignore);
}

function setAttached(value: unknown) {
  const before = attached;
  attached = new Set(Array.isArray(value) ? value.filter(Number.isInteger) : []);
  for (const id of attached) if (!before.has(id)) paint(id);
  for (const id of before) if (!attached.has(id)) paint(id);
}

/** PROTOCOL 2.9: show a share's outcome over every tab's badge; null ends it. */
export function showShare(outcome: ShareBadge) {
  clearTimeout(shareTimer);
  shareTimer = undefined;
  const changed = outcome !== share;
  share = outcome;
  // Written even when unchanged: after a service worker restart the global badge may still hold an old outcome.
  void chrome.action.setBadgeText({ text: outcome ? SHARE_TEXT[outcome] : "" }).catch(ignore);
  if (changed) for (const id of attached) paint(id);
  if (outcome === "sent") shareTimer = setTimeout(() => showShare(null), LIMITS.shareBadgeMs);
}

/** Once per service worker start. A reload of this extension clears every badge; src/run.ts writing the restored
 * attached list back brings them back here. Listens for the service worker's lifetime (nothing to release). */
export function installBadge() {
  if (installed) return;
  installed = true;
  void chrome.action.setBadgeBackgroundColor({ color: COLOR.share }).catch(ignore);
  let heard = false;
  chrome.storage.session.onChanged.addListener((changes) => {
    if (STORE.attachedTabs in changes) { heard = true; setAttached(changes[STORE.attachedTabs].newValue); }
    // The popup removes the failure when it shows it; a "sent" just set (a later share succeeded) stays.
    if (STORE.shareFailure in changes && changes[STORE.shareFailure].newValue === undefined && share !== "sent") showShare(null);
  });
  // A new document clears a tab's own badge, title and color (measured on CfT 159, cross-site navigation): paint again.
  chrome.tabs.onUpdated.addListener((tabId, change) => {
    if (attached.has(tabId) && (change.status !== undefined || change.url !== undefined)) paint(tabId);
  });
  // A service worker restart keeps the badges but not this module's state: a failure the popup has not shown yet
  // (STORE.shareFailure) is "failed" again before the listed tabs are painted, and anything else clears the global one.
  void chrome.storage.session.get([STORE.attachedTabs, STORE.shareFailure]).then(stored => {
    if (share === null) showShare(stored[STORE.shareFailure] ? "failed" : null);
    if (!heard) setAttached(stored[STORE.attachedTabs]);
  }, ignore);
}
