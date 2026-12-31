import { LIMITS, type TabInfo } from "../protocol";

/** Reconnect delay for attempt n (0-based): base * 2^n capped at max (1, 2, 4 … 30 s with the PROTOCOL 4 limits). */
export function backoffMs(attempt: number): number {
  return Math.min(LIMITS.reconnectMaxMs, LIMITS.reconnectBaseMs * 2 ** attempt);
}

/** Subset of chrome.tabs.Tab used by toTabInfo. */
export type ChromeTabLike = {
  id?: number;
  windowId: number;
  url?: string;
  pendingUrl?: string;
  title?: string;
  active: boolean;
  status?: string;
  favIconUrl?: string;
};

/** A tab's address: url, or pendingUrl when url is empty or missing, else "". Windows Chrome can leave the first tab
 * opened with the browser at url "" and pendingUrl set even after the page has loaded (status "complete"). */
export function tabUrl(t: { url?: string; pendingUrl?: string }): string {
  return t.url || t.pendingUrl || "";
}

/** chrome tab → TabInfo. url is tabUrl(t). status "complete" only when status === "complete". favIconUrl only when non-empty.
 * openerTabId only from `opener` (the parent matched by Page.windowOpen), never Chrome's own openerTabId on `t`. */
export function toTabInfo(t: ChromeTabLike, attached: boolean, lairOwned: boolean, opener?: number): TabInfo | null {
  if (t.id === undefined) return null;
  return {
    tabId: t.id,
    windowId: t.windowId,
    url: tabUrl(t),
    title: t.title ?? "",
    active: t.active,
    attached,
    lairOwned,
    status: t.status === "complete" ? "complete" : "loading",
    ...(t.favIconUrl && { favIconUrl: t.favIconUrl }),
    ...(opener !== undefined && { openerTabId: opener }),
  };
}

/** Validates params: returns an error message string for the first problem, or null. spec: field → "number" | "string" | "boolean" | "string[]" with "?" suffix for optional. */
export function checkParams(params: unknown, spec: Record<string, string>): string | null {
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    return "params must be an object";
  }
  const fields = params as Record<string, unknown>;
  for (const [name, rule] of Object.entries(spec)) {
    const optional = rule.endsWith("?");
    const type = optional ? rule.slice(0, -1) : rule;
    const value = Object.hasOwn(fields, name) ? fields[name] : undefined;
    if (value === undefined) {
      if (optional) continue;
      return `params.${name} is required`;
    }
    const valid = type === "string[]"
      ? Array.isArray(value) && Array.from(value).every((item) => typeof item === "string")
      : typeof value === type && (type !== "number" || Number.isFinite(value));
    if (!valid) return `params.${name} must be a ${type}`;
  }
  return null;
}

/** Expected document for an action (PROTOCOL 2.5 execution-time check). */
export type DocumentExpect = { expectOrigin?: string; expectDocumentId?: string };

/** Current document of the tab's main frame. */
export type DocumentNow = { url: string; documentId: string };

/** PROTOCOL 2.5: null when every given expectation holds (or none is given), otherwise the current { origin, documentId }. origin is the URL origin ("null" for opaque or unparsable URLs). */
export function documentMismatch(expect: DocumentExpect, now: DocumentNow): { origin: string; documentId: string } | null {
  if (expect.expectOrigin === undefined && expect.expectDocumentId === undefined) return null;
  let origin = "null";
  try { origin = new URL(now.url).origin; } catch { /* stays "null" */ }
  const differs = (expect.expectOrigin !== undefined && expect.expectOrigin !== origin) ||
    (expect.expectDocumentId !== undefined && expect.expectDocumentId !== now.documentId);
  return differs ? { origin, documentId: now.documentId } : null;
}

/** PROTOCOL 2.4: a new tab inherits its opener's conversation only for web addresses ("" = not known yet, as for
 * window.open() before its first navigation); a browser page such as the new tab page (Ctrl+T can set an opener) does not. */
export function inheritsOpener(url: string): boolean {
  return url === "" || /^(https?:|about:blank|data:|blob:)/i.test(url);
}

/** PROTOCOL 2.4: index of the Page.windowOpen a new tab takes, or -1. opens: oldest first. created: when the tab came.
 * others: when the other tabs still waiting for their parent came. The same address is taken at once; anyAddress (the
 * wait is over) also takes another one, unless it may belong to a tab nearer to it in time. */
export function pickWindowOpen(opens: { url: string; at: number }[], url: string, anyAddress: boolean, created: number, others: number[]): number {
  const fits = (open: { at: number }) => open.at >= created - LIMITS.windowOpenMatchMs;
  const exact = url ? opens.findIndex(open => fits(open) && open.url === url) : -1;
  if (exact >= 0 || !anyAddress) return exact;
  // One that came past half the wait may be for a tab not here yet.
  return opens.findIndex(open => fits(open) && open.at <= created + LIMITS.windowOpenMatchMs / 2 &&
    !others.some(other => Math.abs(open.at - other) < Math.abs(open.at - created)));
}
