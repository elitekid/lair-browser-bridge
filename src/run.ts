// PROTOCOL 2.3 sessionId and 4: Lair's tabs survive a reload or update of this extension within one browser run.
// The working state stays in chrome.storage.session (the popup reads it there); a copy with each tab's debugger target
// id goes to chrome.storage.local, and a fresh extension start takes it back only for tabs whose target id still matches
// (src/compute/run.ts). A browser restart gives every tab a new target id, so nothing old comes back then.
// The old extension's debugger sessions ended with it. Restored attached tabs are not attached again here: the next
// command attaches them (ensureAttached), so nothing is attached while Lair is not there and hello does not wait on tabs.

import { serialIds } from "./cdp";
import { restoreRun, runSnapshot, type RunTab } from "./compute/run";
import { LIMITS, LOCAL_STORE, STORE } from "./protocol";

function warn(error: unknown) {
  console.warn("[lair-bridge] run state", String(error).slice(0, LIMITS.errorTextMaxChars));
}

async function liveTabs(): Promise<RunTab[]> {
  const targets = await chrome.debugger.getTargets();
  return targets.flatMap(target => target.type === "page" && target.tabId !== undefined ?
    [{ tabId: target.tabId, targetId: target.id }] : []);
}

export let freshRun = false;

async function restore() {
  const session = await chrome.storage.session.get(STORE.sessionId);
  if (typeof session[STORE.sessionId] === "string" && session[STORE.sessionId]) return; // a service worker restart
  const [stored, live] = await Promise.all([chrome.storage.local.get(LOCAL_STORE.run), liveTabs()]);
  const run = restoreRun(stored[LOCAL_STORE.run], live);
  if (!run) {
    freshRun = true;
    await chrome.storage.local.remove(LOCAL_STORE.run);
    return; // a new browser run: native.ts makes a new sessionId
  }
  const windowLives = run.lairWindowId !== undefined && await chrome.windows.get(run.lairWindowId).then(() => true, () => false);
  // One write, in line with updateIds: an interrupted restore leaves either nothing or the whole run in session storage.
  await serialIds(() => chrome.storage.session.set({
    [STORE.sessionId]: run.sessionId, [STORE.ownedTabs]: run.owned, [STORE.attachedTabs]: run.attached,
    [STORE.assignments]: Object.fromEntries([...run.owned, ...run.attached, ...run.assigned].map(id =>
      [id, (stored[LOCAL_STORE.run] as { assignments?: import("./protocol").TabAssignments })?.assignments?.[id]]).filter(([, item]) => item)),
    ...(windowLives && { [STORE.lairWindowId]: run.lairWindowId }),
  }));
  // A tab closed while the targets were read had its tabs.onRemoved cleanup before the write above; drop it now.
  // Tabs closed from here on are dropped by that listener.
  const open = new Set((await chrome.tabs.query({})).map(tab => tab.id));
  if (run.owned.every(id => open.has(id)) && run.attached.every(id => open.has(id))) return;
  await serialIds(async () => {
    const s = await chrome.storage.session.get([STORE.ownedTabs, STORE.attachedTabs]);
    const keep = (value: unknown) => (Array.isArray(value) ? value as number[] : []).filter(id => open.has(id));
    await chrome.storage.session.set({ [STORE.ownedTabs]: keep(s[STORE.ownedTabs]), [STORE.attachedTabs]: keep(s[STORE.attachedTabs]) });
  });
  await saveRun();
}

let restoring: Promise<void> | undefined;
/** Once per service worker start, before hello reads the sessionId (src/native.ts). A failed read starts a new run. */
export function restoreRunOnce(): Promise<void> {
  // After a failed read the new run must not be overtaken by the old copy at the next reload.
  restoring ??= restore().catch(async error => {
    warn(error);
    await chrome.storage.local.remove(LOCAL_STORE.run).catch(warn);
  });
  return restoring;
}

let saving = Promise.resolve();
/** Called after the owned or attached tabs or the Lair window change. Serialized; never throws. */
export function saveRun(): Promise<void> {
  saving = saving.then(async () => {
    const s = await chrome.storage.session.get([STORE.sessionId, STORE.ownedTabs, STORE.attachedTabs, STORE.lairWindowId, STORE.assignments]);
    const sessionId = s[STORE.sessionId];
    if (typeof sessionId !== "string" || !sessionId) return;
    const list = (value: unknown) => Array.isArray(value) ? value as number[] : [];
    const owned = list(s[STORE.ownedTabs]), attached = list(s[STORE.attachedTabs]);
    const assignments = (s[STORE.assignments] ?? {}) as Record<string, unknown>;
    const assigned = Object.keys(assignments).map(Number);
    const live = owned.length || attached.length || assigned.length ? await liveTabs() : [];
    const windowId = s[STORE.lairWindowId];
    await chrome.storage.local.set({
      [LOCAL_STORE.run]: { ...runSnapshot(sessionId, owned, attached, typeof windowId === "number" ? windowId : undefined, live, assigned), assignments: s[STORE.assignments] },
    });
  }).catch(warn);
  return saving;
}
