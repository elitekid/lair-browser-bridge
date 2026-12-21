import { BridgeError, DEFAULTS, E, LIMITS, MARK_GROUP, M, STORE } from "../protocol";
import { saveRun } from "../run";

const initialTab = STORE.lairInitialTabId;
let creating = 0;
/** True while ensureWindow is creating the Lair window: its first tab's activation is Lair's (PROTOCOL 2.4 byLair). */
export const creatingWindow = () => creating > 0;
let changes = Promise.resolve();
function change<T>(work: () => Promise<T>) {
  const result = changes.then(work);
  changes = result.then(() => {}, () => {});
  return result;
}

export function installWindows() {
  chrome.windows.onRemoved.addListener(id => {
    void change(async () => {
      const stored = await chrome.storage.session.get(STORE.lairWindowId);
      if (stored[STORE.lairWindowId] === id) {
        await chrome.storage.session.remove([STORE.lairWindowId, initialTab]);
        void saveRun();
      }
    }).catch(console.warn);
  });
}

// PROTOCOL 3: one Lair group per window, for tabs Lair opened. Queued so two calls never both find no group and
// make two (ensureWindow runs inside change(), tabs.open after it, window.ensure may run alongside).
let grouping = Promise.resolve();
// Groups this worker put Lair tabs in: a cleanup at the first connection must not undo a tab Lair just opened.
const ours = new Set<number>();
function grouped(work: () => Promise<void>) {
  const result = grouping.then(work).catch(error => {
    console.warn("Lair group:", String(error).slice(0, LIMITS.errorTextMaxChars));
  });
  grouping = result;
  return result;
}

export function groupLairTab(windowId: number, tabId: number, currentGroupId: number) {
  // A browser without tab groups, or one that refuses (a popup window), still opens the tab: grouping is a mark only.
  return grouped(async () => {
    if (!chrome.tabGroups || !chrome.tabs.group) return;
    const [group] = await chrome.tabGroups.query({ windowId, title: MARK_GROUP.title });
    const groupId = group && currentGroupId === group.id ? group.id :
      await chrome.tabs.group(group ? { tabIds: tabId, groupId: group.id } :
        { tabIds: tabId, createProperties: { windowId } });
    ours.add(groupId);
    if (group?.color !== MARK_GROUP.color) await chrome.tabGroups.update(groupId, MARK_GROUP);
  });
}

/** A fresh run lets go of Lair groups a session restore brought back (PROTOCOL 3); user tabs are never grouped. */
export function ungroupOldLairGroups() {
  return grouped(async () => {
    if (!chrome.tabGroups || !chrome.tabs.group) return;
    for (const group of await chrome.tabGroups.query({ title: MARK_GROUP.title })) {
      if (group.title !== MARK_GROUP.title || ours.has(group.id)) continue;
      const ids = (await chrome.tabs.query({ groupId: group.id })).flatMap(tab => tab.id === undefined ? [] : [tab.id]);
      if (ids.length) await chrome.tabs.ungroup(ids as [number, ...number[]]).catch(() => {});
    }
  });
}

export function ensureWindow({ width = DEFAULTS.window.width, height = DEFAULTS.window.height, left, top, focused = false }: { width?: number; height?: number; left?: number; top?: number; focused?: boolean } = {}) {
  return change(async () => {
    const stored = await chrome.storage.session.get([STORE.lairWindowId, initialTab]);
    const windowId = stored[STORE.lairWindowId];
    if (typeof windowId === "number" && await chrome.windows.get(windowId).catch(() => null)) {
      // Grouped when made: a first tab a person took out of the group stays out (PROTOCOL 3).
      if (focused) await windowMethods[M.windowShow]({ windowId });
      return { windowId };
    }
    creating++;
    const win = await chrome.windows.create({ type: "normal", focused, left, top, width, height, url: "about:blank" })
      .finally(() => { creating--; });
    if (win?.id === undefined) throw new BridgeError(E.internal, "Missing window id");
    const first = win.tabs?.[0] ?? (await chrome.tabs.query({ windowId: win.id }))[0];
    await chrome.storage.session.set({ [STORE.lairWindowId]: win.id, [initialTab]: first?.id ?? null });
    void saveRun();
    if (first?.id !== undefined) await groupLairTab(win.id, first.id, first.groupId);
    return { windowId: win.id };
  });
}

export function takeInitialTab(windowId: number) {
  return change(async () => {
    const stored = await chrome.storage.session.get([STORE.lairWindowId, initialTab]);
    if (stored[STORE.lairWindowId] !== windowId) return undefined;
    await chrome.storage.session.remove(initialTab);
    return stored[initialTab] as number | undefined;
  });
}

export const windowMethods = {
  [M.windowEnsure]: ensureWindow,
  [M.windowShow]: async ({ windowId }: { windowId: number }) => {
    try {
      const { state } = await chrome.windows.get(windowId);
      await chrome.windows.update(windowId, state === "minimized" ? { focused: true, state: "normal" } : { focused: true });
    } catch (error) { throw new BridgeError(E.badParams, String(error).slice(0, LIMITS.errorTextMaxChars)); }
    return {};
  },
};
