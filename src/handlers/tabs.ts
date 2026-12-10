import type { Emit, Handlers } from "../protocol";
import type { EndReason } from "./screencast";
import { ensureAttached, forget, getTab, onDetach, updateIds } from "../cdp";
import { toTabInfo } from "../compute/misc";
import { BridgeError, E, LIMITS, M, STORE } from "../protocol";
import { creatingWindow, ensureWindow, groupLairTab, takeInitialTab } from "./window";

async function flags() {
  const stored = await chrome.storage.session.get([STORE.ownedTabs, STORE.attachedTabs]);
  const attached = stored[STORE.attachedTabs];
  const owned = stored[STORE.ownedTabs];
  // Forward the full tab, including pendingUrl when navigation has yet to commit.
  return (tab: chrome.tabs.Tab) => toTabInfo(tab, Array.isArray(attached) && attached.includes(tab.id),
    Array.isArray(owned) && owned.includes(tab.id));
}

function warn(error: unknown) {
  console.warn(String(error).slice(0, LIMITS.errorTextMaxChars));
}

export function tabs(emit: Emit, stop: (id: number, reason: EndReason) => void): Handlers["methods"] {
  let opening = Promise.resolve();
  const activeTabs = new Map<number, number>();
  let changedDuringSnapshot: Set<number> | undefined = new Set();
  // PROTOCOL 2.4 tabs.activated byLair: tabs Lair is activating right now. An entry lives only while its
  // chrome.tabs call runs (the activation event arrives before the call returns) and only a matching tab consumes it.
  const lairPending = new Set<number>();
  // tabs.open (serialized) creating an active tab in this window: the tab it creates is not known until the call returns.
  let openingIn: number | undefined;
  const openedTabs: number[] = [];
  function clearActive(windowId: number, tabId?: number) {
    changedDuringSnapshot?.add(windowId);
    if (tabId === undefined || activeTabs.get(windowId) === tabId) activeTabs.delete(windowId);
  }
  async function lairActivates<T>(tabId: number, run: () => Promise<T>) {
    lairPending.add(tabId);
    try { return await run(); }
    finally { lairPending.delete(tabId); }
  }
  async function lairOpens<T>(windowId: number, run: () => Promise<T>) {
    openingIn = windowId;
    try { return await run(); }
    finally {
      openingIn = undefined;
      for (const id of openedTabs.splice(0)) lairPending.delete(id);
    }
  }
  chrome.tabs.onCreated.addListener(tab => {
    // Only the first tab created there during the call is Lair's; later ones are someone else's.
    if (openingIn === undefined || tab.windowId !== openingIn || tab.id === undefined || openedTabs.length) return;
    openedTabs.push(tab.id);
    lairPending.add(tab.id);
  });

  // Closing a tab detaches the debugger first (reason target_closed): report that as the tab closing.
  onDetach((tabId, reason) => { stop(tabId, reason === "target_closed" ? "tab_closed" : "detached"); emit(M.tabDetached, { tabId, reason }); });
  chrome.tabs.onRemoved.addListener((tabId, { windowId }) => {
    clearActive(windowId, tabId);
    lairPending.delete(tabId);
    stop(tabId, "tab_closed");
    void forget(tabId).catch(warn);
    void updateIds(STORE.ownedTabs, tabId, false).catch(warn);
    emit(M.tabsRemoved, { tabId });
  });
  chrome.tabs.onDetached.addListener((tabId, { oldWindowId }) => clearActive(oldWindowId, tabId));
  chrome.windows.onRemoved.addListener(windowId => clearActive(windowId));
  chrome.tabs.onActivated.addListener(({ windowId, tabId }) => {
    changedDuringSnapshot?.add(windowId);
    const previous = activeTabs.get(windowId);
    activeTabs.set(windowId, tabId);
    const byLair = lairPending.delete(tabId) || (previous === undefined && creatingWindow());
    emit(M.tabsActivated, { tabId, windowId, ...(previous !== undefined && previous !== tabId && { previousTabId: previous }), byLair });
    void flags().then(async info => {
      if (previous === undefined) {
        const windowTabs = await chrome.tabs.query({ windowId });
        const active = activeTabs.get(windowId);
        if (active === undefined) return;
        for (const tab of windowTabs) {
          const update = info({ ...tab, active: tab.id === active });
          if (update) emit(M.tabsUpdated, { tab: update });
        }
        return;
      }
      const tabIds = previous === tabId ? [tabId] : [tabId, previous];
      const currentTabs = await Promise.all(tabIds.map(async id => {
        try { return info(await getTab(id)); }
        catch (error) {
          if (error instanceof BridgeError && error.code === E.noTab) return null;
          throw error;
        }
      }));
      for (const tab of currentTabs) {
        if (tab) emit(M.tabsUpdated, { tab });
      }
    }).catch(warn);
  });
  void chrome.tabs.query({ active: true }).then(active => {
    for (const { id, windowId } of active) {
      if (id !== undefined && !changedDuringSnapshot?.has(windowId)) activeTabs.set(windowId, id);
    }
  }).catch(warn).finally(() => { changedDuringSnapshot = undefined; });
  chrome.tabs.onUpdated.addListener((_, change, tab) => {
    if (["status", "url", "pendingUrl", "title", "favIconUrl"].some(key => key in change)) {
      void flags().then(info => emit(M.tabsUpdated, { tab: info(tab) })).catch(warn);
    }
  });
  return {
    [M.tabsList]: async ({ lairOwnedOnly }) => {
      const info = await flags();
      return { tabs: (await chrome.tabs.query({})).map(info).filter(tab => tab && (!lairOwnedOnly || tab.lairOwned)) };
    },
    [M.tabsOpen]: ({ url, background }) => {
      const result = opening.then(async () => {
        const { windowId } = await ensureWindow();
        const existing = await chrome.tabs.query({ windowId });
        const initial = existing[0];
        const initialId = await takeInitialTab(windowId);
        const reuse = existing.length === 1 && initial.id !== undefined && initial.id === initialId &&
          ["about:blank", "chrome://newtab/"].includes(initial.pendingUrl || initial.url || "");
        // Only a new active tab changes the active tab; the reused blank tab is already the active one.
        const tab = reuse ? await chrome.tabs.update(initial.id!, { url }) : background ?
          await chrome.tabs.create({ windowId, url, active: false }) :
          await lairOpens(windowId, () => chrome.tabs.create({ windowId, url, active: true }));
        if (tab?.id === undefined) throw new BridgeError(E.noTab, "Missing tab id");
        await updateIds(STORE.ownedTabs, tab.id, true);
        await groupLairTab(windowId, tab.id, tab.groupId);
        return { tab: (await flags())(await getTab(tab.id)) };
      });
      opening = result.then(() => {}, () => {});
      return result;
    },
    [M.tabsClose]: async ({ tabId }) => { await getTab(tabId); await chrome.tabs.remove(tabId); return {}; },
    [M.tabsActivate]: async ({ tabId, by = "user" }) => {
      // PROTOCOL 2.4: the active tab of its window only; never focus or raise the window.
      // by:"agent" reads the Lair window first so the tab's window is as fresh as possible when compared.
      const stored = by === "agent" ? await chrome.storage.session.get(STORE.lairWindowId) : undefined;
      const tab = await getTab(tabId);
      if (stored && tab.windowId !== stored[STORE.lairWindowId]) return { activated: false };
      if (tab.active) return { activated: true };
      await lairActivates(tabId, () => chrome.tabs.update(tabId, { active: true }));
      return { activated: true };
    },
    [M.tabAttach]: async ({ tabId }) => { await ensureAttached(tabId); return {}; },
    [M.tabDetach]: async ({ tabId }) => {
      await getTab(tabId);
      try { await chrome.debugger.detach({ tabId }); }
      catch (error) { throw new BridgeError(E.notAttached, String(error).slice(0, LIMITS.errorTextMaxChars)); }
      stop(tabId, "detached");
      await forget(tabId);
      return {};
    },
  };
}
