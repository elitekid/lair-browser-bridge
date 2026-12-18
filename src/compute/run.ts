// PROTOCOL 2.3 sessionId and 4 (reconnect): what the extension keeps across its own reload or update within one
// browser run. Tab ids are only unique within a browser run, so a saved tab counts only when the same tab id still has
// the same debugger target id (a random id the browser gives each tab; a browser restart gives new ones).

/** A tab as the debugger lists it (chrome.debugger.getTargets, page targets). */
export type RunTab = { tabId: number; targetId: string };

/** chrome.storage.local LOCAL_STORE.run. */
export type RunSnapshot = {
  sessionId: string; tabs: RunTab[]; owned: number[]; attached: number[]; lairWindowId?: number;
  /** Tabs with a conversation (PROTOCOL 2.4) that are neither owned nor attached, e.g. a handed-over tab's child. */
  assigned?: number[];
};

/** The state restored after a fresh extension start, or null when it is not the same browser run (start fresh). */
export type RestoredRun = { sessionId: string; owned: number[]; attached: number[]; assigned: number[]; lairWindowId?: number };

const isId = (value: unknown): value is number => Number.isInteger(value);
const ids = (value: unknown): number[] => Array.isArray(value) ? [...new Set(value.filter(isId))] : [];

/** The snapshot to save: the owned, attached and assigned tabs with their target ids now (tabs without a target are left out). */
export function runSnapshot(
  sessionId: string, owned: number[], attached: number[], lairWindowId: number | undefined, live: RunTab[],
  assigned: number[] = [],
): RunSnapshot {
  const kept = new Set([...owned, ...attached, ...assigned]);
  const tabs = live.filter(tab => kept.has(tab.tabId));
  const present = new Set(tabs.map(tab => tab.tabId));
  return {
    sessionId, tabs,
    owned: ids(owned).filter(id => present.has(id)), attached: ids(attached).filter(id => present.has(id)),
    ...(isId(lairWindowId) && { lairWindowId }),
    ...(assigned.length && { assigned: ids(assigned).filter(id => present.has(id)) }),
  };
}

/**
 * After a fresh extension start (session storage empty): the saved run when at least one saved tab still has the
 * same target id, keeping only those tabs; otherwise null. saved comes from storage, so any shape is checked.
 */
export function restoreRun(saved: unknown, live: RunTab[]): RestoredRun | null {
  if (!saved || typeof saved !== "object") return null;
  const run = saved as Partial<Record<keyof RunSnapshot, unknown>>;
  if (typeof run.sessionId !== "string" || !run.sessionId || !Array.isArray(run.tabs)) return null;
  const now = new Map(live.map(tab => [tab.tabId, tab.targetId]));
  const same = new Set<number>();
  for (const tab of run.tabs as unknown[]) {
    const { tabId, targetId } = (tab ?? {}) as Partial<RunTab>;
    if (isId(tabId) && typeof targetId === "string" && targetId && now.get(tabId) === targetId) same.add(tabId);
  }
  if (!same.size) return null;
  return {
    sessionId: run.sessionId,
    owned: ids(run.owned).filter(id => same.has(id)), attached: ids(run.attached).filter(id => same.has(id)),
    assigned: ids(run.assigned).filter(id => same.has(id)),
    ...(isId(run.lairWindowId) && { lairWindowId: run.lairWindowId }),
  };
}
