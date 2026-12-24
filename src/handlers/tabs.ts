import type { Emit, Handlers, TabAssignments } from "../protocol";
import type { EndReason } from "./screencast";
import { saveRun } from "../run";
import { pageState, serialIds, attach, attachSettled, ensureAttached, forget, getTab, onDetach, onEvent, releaseEarly, updateIds } from "../cdp";
import { inheritsOpener, toTabInfo } from "../compute/misc";
import { BridgeError, E, LIMITS, M, POPUP, STORE } from "../protocol";
import { beforeDetach } from "./mark";
import { creatingWindow, ensureWindow, groupLairTab, takeInitialTab } from "./window";

type Assignment = TabAssignments[number];
function assign(id: number, value?: Assignment, onlyTransferred = false) {
  return serialIds(async () => {
    const stored = await chrome.storage.session.get(STORE.assignments);
    const entries: TabAssignments = (stored[STORE.assignments] as TabAssignments | undefined) ?? {};
    if (onlyTransferred && !entries[id]?.transferred) return;
    if (value) entries[id] = value;
    else if (entries[id]) delete entries[id];
    else return;
    await chrome.storage.session.set({ [STORE.assignments]: entries });
  });
}

type Openers = Record<number, number>;
/** PROTOCOL 2.4 TabInfo.openerTabId: the parent a tab's Page.windowOpen named; undefined parent forgets the tab. */
function setOpener(id: number, parent?: number) {
  return serialIds(async () => {
    const entries: Openers = ((await chrome.storage.session.get(STORE.openers))[STORE.openers] as Openers | undefined) ?? {};
    if (parent !== undefined) entries[id] = parent;
    else if (entries[id] !== undefined) delete entries[id];
    else return;
    await chrome.storage.session.set({ [STORE.openers]: entries });
  });
}

async function flags(downloadsFor?: string) {
  const stored = await chrome.storage.session.get([STORE.ownedTabs, STORE.attachedTabs, STORE.assignments, STORE.openers]);
  const attached = stored[STORE.attachedTabs];
  const owned = stored[STORE.ownedTabs];
  const openers = stored[STORE.openers] as Openers | undefined;
  // Forward the full tab, including pendingUrl when navigation has yet to commit.
  return (tab: chrome.tabs.Tab) => {
    const info = toTabInfo(tab, Array.isArray(attached) && attached.includes(tab.id),
      Array.isArray(owned) && owned.includes(tab.id), tab.id === undefined ? undefined : openers?.[tab.id]);
    if (!info) return null;
    const assignment: Assignment | undefined = (stored[STORE.assignments] as TabAssignments | undefined)?.[info.tabId];
    const state = pageState(info.tabId);
    const downloads = downloadsFor ? state?.downloads?.filter(item => item.turnId === downloadsFor)
      .map(({ guid, name, state }) => ({ guid, name, state })) : undefined;
    return { ...info, ...assignment, dialog: undecided.has(info.tabId) ? undefined : state?.dialog, downloads };
  };
}

/** Tabs attached at creation whose parent is not known yet: a dialog there may be a stranger's, so Lair hears of it only once they join. */
export const undecided = new Set<number>();

function warn(error: unknown) {
  console.warn(String(error).slice(0, LIMITS.errorTextMaxChars));
}

export function tabs(emit: Emit, stop: (id: number, reason: EndReason) => void, connected: () => boolean): Handlers["methods"] {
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
  // PROTOCOL 2.4 (conversation of a new tab): a tab a page opened from a Lair tab or a handed-over tab joins that conversation.
  /** True when it sent tabs.updated for the child. guessed: see Opener. */
  async function inherit(id: number, parent: number, guessed?: boolean) {
    await opening;
    const stored = await chrome.storage.session.get([STORE.assignments, STORE.ownedTabs]);
    const source = (stored[STORE.assignments] as TabAssignments | undefined)?.[parent];
    // The child copies the parent: a handed-over user tab's child stays the user's (not lairOwned) in that conversation.
    const owned = !!(stored[STORE.ownedTabs] as number[] | undefined)?.includes(parent);
    if (!owned && !source?.transferred) return false;
    // tabs.open or tab.attach may have given the child its own conversation while the parent was being found: that wins.
    const claimed = await serialIds(async () => {
      const entries = ((await chrome.storage.session.get(STORE.assignments))[STORE.assignments] as TabAssignments | undefined) ?? {};
      if (entries[id]) return false;
      if (!source) return true;
      entries[id] = { conversation: source.conversation, ...(source.transferred && { transferred: true }) };
      await chrome.storage.session.set({ [STORE.assignments]: entries });
      return true;
    });
    if (!claimed) return false;
    if (owned) await updateIds(STORE.ownedTabs, id, true);
    else {
      // A handed-over tab's child is a user tab Lair cannot attach on its own: attach it like its parent, or let it go.
      await ensureAttached(id).catch(async error => { warn(error); await assign(id); });
      await saveRun();
    }
    if (!await announce(id)) {
      await assign(id);
      if (owned) await updateIds(STORE.ownedTabs, id, false);
    } else if (owned && !guessed && connected() && pageState(parent)) {
      // Not awaited above: a page that blocks attaching must not keep its tab from being announced.
      void ensureAttached(id).then(() => announce(id)).catch(warn);
    }
    return true;
  }
  /** False when the tab is gone. */
  async function announce(id: number) {
    // tabs.get last, with nothing awaited before emit: a tab closed meanwhile is not announced after tabs.removed.
    const info = await flags();
    const child = await chrome.tabs.get(id).catch(() => null);
    const tab = child && info(child);
    if (tab) emit(M.tabsUpdated, { tab });
    return !!child;
  }
  /** A tab Lair opened or a handed-over tab: tabs its page opens join it (see inherit). */
  const isLairs = (stored: Record<string, unknown>, id: number) => !!(stored[STORE.ownedTabs] as number[] | undefined)?.includes(id) ||
    !!(stored[STORE.assignments] as TabAssignments | undefined)?.[id]?.transferred;
  // Kept in memory for tabs.onCreated, where even one storage read can be too late (see there).
  const lairs: Record<string, unknown> = {};
  chrome.storage.session.onChanged.addListener(changes => {
    for (const key of [STORE.ownedTabs, STORE.assignments]) if (key in changes) lairs[key] = changes[key].newValue;
  });
  void chrome.storage.session.get([STORE.ownedTabs, STORE.assignments]).then(stored => {
    for (const key in stored) if (!(key in lairs)) lairs[key] = stored[key];
  }).catch(warn);
  // Chrome's openerTabId is the tab that was active when the new tab came, not the page that opened it
  // (a background Lair tab's window.open names the active tab). Page.windowOpen from an attached tab names the real one.
  const windowOpens: { parent: number; url: string; at: number }[] = [];
  const wakers = new Set<() => void>();
  /** New tabs still waiting for their parent: closing one ends its wait so it does not take another tab's event,
   * and the address a link's tab gets after onCreated (created with none) is matched at once. */
  const waiting = new Map<number, { cancel: () => void; address: (url: string) => void }>();
  onEvent((tabId, method, params) => {
    if (method !== "Page.windowOpen") return;
    windowOpens.push({ parent: tabId, url: String(params.url ?? ""), at: Date.now() });
    if (windowOpens.length > LIMITS.windowOpens) windowOpens.shift();
    for (const wake of wakers) wake();
  });
  // The same address is taken at once; any other only when the wait ends, so a tab still waiting does not take
  // the event of a tab created after it. Only events from the match window around the tab's creation count.
  // exact: matched by address, so the parent is sure (TabInfo.openerTabId); any other match may be another tab's event.
  function takeWindowOpen(url: string, anyAddress: boolean, since: number) {
    while (windowOpens.length && windowOpens[0].at < Date.now() - 2 * LIMITS.windowOpenMatchMs) windowOpens.shift();
    const fits = (open: { at: number }) => open.at >= since;
    const exact = url ? windowOpens.findIndex(open => fits(open) && open.url === url) : -1;
    const index = exact >= 0 ? exact : anyAddress ? windowOpens.findIndex(fits) : -1;
    if (index < 0) return;
    const [open] = windowOpens.splice(index, 1);
    return { parent: open.parent, exact: exact >= 0, guessed: open.url !== url };
  }
  /** parent: who opened the tab; confirmed: named by that parent's Page.windowOpen (TabInfo.openerTabId); guessed: matched by
   * time although the tab's address is another one or still unknown. It may be a user's own tab, so it is not attached without a command. */
  type Opener = { parent?: number; confirmed?: true; guessed?: boolean };
  /** Whether a tab just created may come from a Lair tab's page. Most have no address yet. */
  function mayJoin(url: string) {
    if (!connected()) return false;
    const since = Date.now() - LIMITS.windowOpenMatchMs;
    return windowOpens.some(open => open.at >= since && (!url || open.url === url) && isLairs(lairs, open.parent));
  }
  function openerOf(tab: chrome.tabs.Tab & { id: number }, url: string): Promise<Opener> {
    const since = Date.now() - LIMITS.windowOpenMatchMs;
    return new Promise(resolve => {
      const end = (found: Opener) => {
        clearTimeout(timer);
        wakers.delete(wake);
        waiting.delete(tab.id);
        resolve(found);
      };
      // No Page.windowOpen: trust openerTabId only when that tab sends no events (not attached by Lair).
      const done = (found: ReturnType<typeof takeWindowOpen>) => end(found ? { parent: found.parent, ...(found.exact ? { confirmed: true as const } : { guessed: found.guessed }) } :
        { parent: tab.openerTabId !== undefined && !pageState(tab.openerTabId) ? tab.openerTabId : undefined });
      const wake = () => { const found = takeWindowOpen(url, false, since); if (found) done(found); };
      // A link's tab waiting for its server has an address by now, but no tabs.onUpdated has told it.
      const timer = setTimeout(async () => {
        const now = await chrome.tabs.get(tab.id).catch(() => undefined);
        if (!waiting.has(tab.id)) return;
        url = now?.pendingUrl || now?.url || url;
        done(takeWindowOpen(url, true, since));
      }, LIMITS.windowOpenMatchMs);
      wakers.add(wake);
      waiting.set(tab.id, {
        cancel: () => end({}),
        address: next => { if (next && next !== url) { url = next; wake(); } },
      });
      wake();
    });
  }
  chrome.tabs.onCreated.addListener(tab => {
    const url = tab.pendingUrl || tab.url || "";
    if (tab.id !== undefined && (tab.openerTabId !== undefined || windowOpens.length) && inheritsOpener(url)) {
      const id = tab.id;
      // Chrome hands a dialog only to a debugger that was there when it opened, and the new page may open one in its
      // first script (PROTOCOL 2.4 dialogs). The address that names the parent comes too late for that, so a tab that
      // may be a Lair tab's child is attached at once and let go if it turns out not to be.
      let stranger = false;
      const early = mayJoin(url) ? attach(id, () => stranger, tab, true).then(() => true, error => { warn(error); return false; }) : undefined;
      if (early) undecided.add(id);
      const decide = () => {
        const dialog = undecided.delete(id) && pageState(id)?.dialog;
        if (dialog) emit(M.dialogOpening, { tabId: id, ...dialog });
      };
      /** Undoes the early attach unless Lair uses the tab by now, even while this runs. True when it did. */
      const letGo = async () => {
        if (!early || isLairs(await chrome.storage.session.get([STORE.ownedTabs, STORE.assignments]), id)) return false;
        stranger = true; // a pending attach ends itself, unless a command joined it
        if (!await early) return false;
        await releaseEarly(id, beforeDetach);
        return !pageState(id);
      };
      void openerOf({ ...tab, id }, url).then(async ({ parent, confirmed, guessed }) => {
        const child = parent !== undefined && parent !== id;
        if (child && !guessed && isLairs(lairs, parent)) decide();
        if (child && confirmed) await setOpener(id, parent);
        let released = guessed && await letGo();
        // PROTOCOL 2.4 openerTabId: Lair hears of it at once, from inherit or from its own update.
        const announced = child && await inherit(id, parent, guessed);
        if (!announced) {
          released ||= await letGo();
          if (released || (child && confirmed)) await announce(id);
        }
      }).catch(warn).finally(decide);
    }
    // Only the first tab created there during the call is Lair's; later ones are someone else's.
    if (openingIn === undefined || tab.windowId !== openingIn || tab.id === undefined || openedTabs.length) return;
    openedTabs.push(tab.id);
    lairPending.add(tab.id);
  });

  // Closing a tab detaches the debugger first (reason target_closed): report that as the tab closing.
  onDetach((tabId, reason) => {
    void assign(tabId, undefined, true).catch(warn);
    stop(tabId, reason === "target_closed" ? "tab_closed" : "detached");
    emit(M.tabDetached, { tabId, reason });
  });

  // One detach per tab at a time: a second call (Disconnect pressed again, or tab.detach meanwhile) waits for the first.
  const detaching = new Map<number, Promise<void>>();
  function detach(tabId: number): Promise<void> {
    const running = detaching.get(tabId);
    if (running) return running;
    const done = detachNow(tabId).finally(() => detaching.delete(tabId));
    detaching.set(tabId, done);
    return done;
  }

  async function detachNow(tabId: number) {
    await getTab(tabId);
    await attachSettled(tabId);
    await beforeDetach(tabId);
    try { await chrome.debugger.detach({ tabId }); }
    catch (error) {
      // A tab kept attached across a reload of this extension (src/run.ts) is attached again only by its next command.
      // A tab a handed-over tab opened is in its conversation before any command attached it: let it go all the same.
      const stored = await chrome.storage.session.get([STORE.attachedTabs, STORE.assignments]);
      const listed = stored[STORE.attachedTabs];
      const handedOver = (stored[STORE.assignments] as TabAssignments | undefined)?.[tabId]?.transferred;
      if (!handedOver && (!Array.isArray(listed) || !listed.includes(tabId))) {
        throw new BridgeError(E.notAttached, String(error).slice(0, LIMITS.errorTextMaxChars));
      }
    }
    stop(tabId, "detached");
    await assign(tabId, undefined, true);
    await forget(tabId);
  }

  // The popup's Disconnect (an extension page only): the same as the debugging bar's Cancel, which a detach this
  // extension makes itself does not fire (chrome.debugger.onDetach), so tab.detached is sent here.
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL("")) || message?.method !== POPUP.stopTab) return;
    const tabId = message.tabId;
    if (typeof tabId !== "number") return;
    const joined = detaching.has(tabId); // the detach already running reports itself
    void detach(tabId).then(() => {
      if (!joined) emit(M.tabDetached, { tabId, reason: "canceled_by_user" });
      reply({ ok: true });
    }, error => { warn(error); reply({ ok: false }); });
    return true;
  });
  chrome.tabs.onRemoved.addListener((tabId, { windowId }) => {
    clearActive(windowId, tabId);
    for (let i = windowOpens.length - 1; i >= 0; i--) if (windowOpens[i].parent === tabId) windowOpens.splice(i, 1);
    waiting.get(tabId)?.cancel();
    lairPending.delete(tabId);
    stop(tabId, "tab_closed");
    void assign(tabId).catch(warn);
    void setOpener(tabId).catch(warn);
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
  chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
    waiting.get(tabId)?.address(tab.pendingUrl || tab.url || "");
    if (["status", "url", "pendingUrl", "title", "favIconUrl"].some(key => key in change)) {
      void flags().then(info => emit(M.tabsUpdated, { tab: info(tab) })).catch(warn);
    }
  });
  return {
    [M.tabsList]: async ({ lairOwnedOnly, downloadsFor }) => {
      const info = await flags(downloadsFor);
      return { tabs: (await chrome.tabs.query({})).map(info).filter(tab => tab && (!lairOwnedOnly || tab.lairOwned)) };
    },
    [M.tabsOpen]: ({ url, background, conversation }) => {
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
        if (conversation) await assign(tab.id, { conversation });
        await updateIds(STORE.ownedTabs, tab.id, true);
        // The reused first tab was grouped with its window; if a person took it out, it stays out (PROTOCOL 3).
        if (!reuse) await groupLairTab(windowId, tab.id, tab.groupId);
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
    [M.tabAttach]: async ({ tabId, conversation }) => {
      await ensureAttached(tabId);
      if (conversation === undefined) return {};
      // PROTOCOL 2.4 (handed-over tab): a user tab handed to this conversation; a Lair tab just changes conversation.
      const owned = (await chrome.storage.session.get(STORE.ownedTabs))[STORE.ownedTabs];
      const lairOwned = Array.isArray(owned) && owned.includes(tabId);
      await assign(tabId, lairOwned ? { conversation } : { conversation, transferred: true });
      await saveRun();
      emit(M.tabsUpdated, { tab: (await flags())(await getTab(tabId)) });
      return {};
    },
    [M.tabDetach]: async ({ tabId }) => {
      await detach(tabId);
      return {};
    },
  };
}
