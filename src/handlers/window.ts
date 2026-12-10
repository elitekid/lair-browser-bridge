import { BridgeError, DEFAULTS, E, LIMITS, M, STORE } from "../protocol";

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
      }
    }).catch(console.warn);
  });
}

export async function groupLairTab(windowId: number, tabId: number, currentGroupId: number) {
  const [group] = await chrome.tabGroups.query({ windowId, title: "Lair" });
  const groupId = group && currentGroupId === group.id ? group.id :
    await chrome.tabs.group(group ? { tabIds: tabId, groupId: group.id } :
      { tabIds: tabId, createProperties: { windowId } });
  if (group?.color !== "blue") await chrome.tabGroups.update(groupId, { title: "Lair", color: "blue" });
}

export function ensureWindow({ width = DEFAULTS.window.width, height = DEFAULTS.window.height }: { width?: number; height?: number } = {}) {
  return change(async () => {
    const stored = await chrome.storage.session.get([STORE.lairWindowId, initialTab]);
    const windowId = stored[STORE.lairWindowId];
    if (typeof windowId === "number" && await chrome.windows.get(windowId).catch(() => null)) {
      const tabId = stored[initialTab];
      if (typeof tabId === "number") {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (tab?.windowId === windowId) await groupLairTab(windowId, tabId, tab.groupId);
      }
      return { windowId };
    }
    creating++;
    const win = await chrome.windows.create({ type: "normal", focused: false, width, height, url: "about:blank" })
      .finally(() => { creating--; });
    if (win?.id === undefined) throw new BridgeError(E.internal, "Missing window id");
    const first = win.tabs?.[0] ?? (await chrome.tabs.query({ windowId: win.id }))[0];
    await chrome.storage.session.set({ [STORE.lairWindowId]: win.id, [initialTab]: first?.id ?? null });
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
