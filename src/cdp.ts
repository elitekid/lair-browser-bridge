import type { MainDocNetwork } from "./compute/signals";
import { BridgeError, E, LIMITS, STORE } from "./protocol";
import { saveRun } from "./run";

type Listener = (tabId: number, method: string, params: Record<string, any>) => void;
type Session = {
  dialog?: { type: string; message: string; defaultPrompt?: string };
  interrupts?: Set<(error: BridgeError) => void>;
  /** PROTOCOL 2.4 console: Runtime.enable sent on the first page.console, not at attach (pages can detect it). */
  console?: Promise<unknown>;
  lines?: string[];
  downloads?: { turnId?: string; guid: string; name: string; state: string }[];
  frame?: string; loader?: string; request?: string; network: MainDocNetwork;
  /** Main frame loaderId (PROTOCOL 2.5 documentId), kept from attach and Page.frameNavigated. */
  document?: string;
  ready?: Promise<void>; releasing?: boolean;
  /** Cancel checks of callers that joined a pending attach; dropped once it settles. */
  waiters?: (() => boolean)[];
  /** Attached ahead of any command (tabs.onCreated) and not used since: releaseEarly may still undo it. */
  early?: boolean;
};
const sessions = new Map<number, Session>();
/** PROTOCOL 2.4 turnId of the last page.* command per tab, kept apart from the session so a command that attaches first still counts. */
const turns = new Map<number, string>();
/** Temporary attachments of 2.9 shares per tab: how many shares use it and whether a share attached it. */
type Borrowed = { users: number; mine: boolean; ready: Promise<void> };
const borrowed = new Map<number, Borrowed>();
/**
 * Cleanup and the dialog answer itself must go through while a dialog is open. Page.startScreencast is handled by the
 * browser, not the paused page, and a quality change stops and starts the stream.
 */
const DIALOG_FREE = new Set(["Page.handleJavaScriptDialog", "Page.stopScreencast", "Page.startScreencast",
  "Page.screencastFrameAck", "Runtime.releaseObjectGroup", "Overlay.hideHighlight"]);
const listeners = new Set<Listener>();
const detachListeners = new Set<(tabId: number, reason: string) => void>();
let writes = Promise.resolve();

/** Runs after every earlier owned/attached list write, so a read-modify-write of those lists never interleaves. */
export function serialIds<T>(task: () => Promise<T>): Promise<T> {
  const write = writes.then(task);
  writes = write.then(() => {}, console.warn);
  return write;
}

export function updateIds(key: string, id: number, add: boolean) {
  return serialIds(async () => {
    const stored = await chrome.storage.session.get(key);
    const previous = stored[key];
    const ids = new Set<number>(Array.isArray(previous) ? previous : []);
    if (ids.has(id) === add) return;
    if (add) ids.add(id);
    else ids.delete(id);
    await chrome.storage.session.set({ [key]: [...ids] });
    // Awaited: once tab.detach or tab.attach answers, a reload of this extension must see the same lists.
    await saveRun();
  });
}

export async function getTab(id: number) {
  try { return await chrome.tabs.get(id); }
  catch (error) {
    turns.delete(id); // set by a late command for a tab already gone; no tabs.onRemoved will come for it
    throw new BridgeError(E.noTab, String(error).slice(0, LIMITS.errorTextMaxChars));
  }
}

export function pageState(tabId: number) { return sessions.get(tabId); }
export function setTurn(tabId: number, turnId: string) { turns.set(tabId, turnId); }

/** PROTOCOL 2.4 dialogs: waits for work but fails with dialog_open as soon as a dialog opens on the tab. */
export function untilDialog<T>(tabId: number, work: Promise<T>): Promise<T> {
  const session = sessions.get(tabId);
  if (!session) return work;
  if (session.dialog) return Promise.reject(new BridgeError(E.dialogOpen, session.dialog.message, session.dialog));
  let interrupt!: (error: BridgeError) => void;
  const opened = new Promise<never>((_, reject) => { interrupt = reject; });
  (session.interrupts ??= new Set()).add(interrupt);
  return Promise.race([work, opened]).finally(() => { session.interrupts?.delete(interrupt); });
}

/** PROTOCOL 2.4 console: turns console capture on once per attachment; a failed try is tried again next time. */
export async function enableConsole(tabId: number) {
  const session = sessions.get(tabId);
  if (!session) return;
  session.console ??= send(tabId, "Runtime.enable").catch(error => {
    if (sessions.get(tabId) === session) session.console = undefined;
    throw error;
  });
  await session.console;
}

/**
 * PROTOCOL 2.9: runs a few CDP calls on a tab for a share. Uses this extension's attachment when there is one;
 * otherwise attaches without enabling any domain and detaches after, unless Lair attached the tab in the meantime.
 */
export async function borrow<T>(tabId: number, run: (own: boolean) => Promise<T>): Promise<T> {
  const existing = sessions.get(tabId);
  if (existing?.ready && !borrowed.has(tabId)) {
    await existing.ready;
    if (sessions.get(tabId) === existing) return run(false);
  }
  // Shares of one tab share one temporary attachment; the last one to finish detaches it.
  let entry = borrowed.get(tabId);
  if (!entry) {
    const created: Borrowed = { users: 0, mine: false, ready: Promise.resolve() };
    created.ready = chrome.debugger.attach({ tabId }, "1.3").then(() => { created.mine = true; }, error => {
      if (!/already attached/i.test(String(error))) throw new BridgeError(E.attachFailed, String(error).slice(0, LIMITS.errorTextMaxChars));
    });
    borrowed.set(tabId, entry = created);
  }
  entry.users++;
  try {
    await entry.ready;
    return await run(entry.mine);
  } finally {
    if (--entry.users === 0) {
      // A detach in the meantime dropped this entry (a later share has its own): leave that one alone.
      if (borrowed.get(tabId) === entry) borrowed.delete(tabId);
      // Lair may have started attaching this tab meanwhile: it takes the attachment over once it settles; if it
      // gave up before attaching, the attachment is still the share's to remove.
      await sessions.get(tabId)?.ready?.catch(() => {});
      if (entry.mine && !sessions.has(tabId)) await chrome.debugger.detach({ tabId }).catch(() => {});
    }
  }
}

export async function send<T = Record<string, any>>(
  tabId: number, method: string, params: object = {}, timeoutMs: number = LIMITS.requestTimeoutMs,
  trackCompletion?: (completion: Promise<unknown>) => void,
): Promise<T> {
  const session = DIALOG_FREE.has(method) ? undefined : sessions.get(tabId);
  if (session?.dialog) throw new BridgeError(E.dialogOpen, session.dialog.message, session.dialog);
  let interrupt: ((error: BridgeError) => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      if (session) {
        interrupt = reject;
        (session.interrupts ??= new Set()).add(interrupt);
      }
      timer = setTimeout(() => reject(new BridgeError(E.timeout, method)), timeoutMs);
    });
    const command = chrome.debugger.sendCommand({ tabId }, method, params);
    trackCompletion?.(command);
    return await Promise.race([command, timeout]) as T;
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    const message = (error instanceof Error ? error.message : String(error)).slice(0, LIMITS.errorTextMaxChars);
    if (/no tab with|target closed/i.test(message)) { turns.delete(tabId); throw new BridgeError(E.noTab, message); }
    if (/not attached|detached/i.test(message)) throw new BridgeError(E.notAttached, message);
    throw new BridgeError(E.cdpError, message, { cdp: message });
  } finally { clearTimeout(timer); if (interrupt) session?.interrupts?.delete(interrupt); }
}

export function forget(tabId: number) {
  sessions.delete(tabId);
  turns.delete(tabId);
  return updateIds(STORE.attachedTabs, tabId, false);
}

/**
 * Vivaldi shows a new tab 0 px wide for up to about 1.5 s. A debugger attached in that time leaves the tab stuck
 * (screencast, evaluate and screenshots time out), so a fresh attach waits for a width first. Other browsers report
 * the width at once and skip the wait; a discarded tab or a minimized window is not waited for.
 */
async function waitForLayout(tabId: number, isCancelled: () => boolean, known?: chrome.tabs.Tab) {
  const deadline = performance.now() + LIMITS.layoutWaitMs;
  for (;;) {
    const tab = known ?? await chrome.tabs.get(tabId).catch(() => null);
    known = undefined;
    if (!tab || tab.width !== 0 || tab.discarded || isCancelled?.() || performance.now() >= deadline) return;
    const window = await chrome.windows.get(tab.windowId).catch(() => null);
    if (!window || window.state === "minimized") return;
    await new Promise(resolve => setTimeout(resolve, LIMITS.layoutPollMs));
  }
}

/**
 * A dialog that opens meanwhile holds the answers back until it closes: the tab counts as attached then (PROTOCOL 2.4)
 * and the rest follows. Not through send(), which refuses commands while a dialog is open.
 */
async function setUp(tabId: number, session: Session) {
  const command = (method: string, params = {}) => chrome.debugger.sendCommand({ tabId }, method, params);
  const work = Promise.all([
    command("Page.enable"),
    command("Page.setLifecycleEventsEnabled", { enabled: true }),
    command("Network.enable"),
    command("Page.getFrameTree").then((tree: any) => {
      session.frame ??= tree.frameTree.frame.id;
      session.document ??= tree.frameTree.frame.loaderId;
    }),
  ]);
  work.catch(() => {}); // the tab may close with its dialog
  let timer: ReturnType<typeof setTimeout> | undefined;
  const blocked = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BridgeError(E.timeout, "The page does not answer")), LIMITS.attachSetupMs);
  });
  try { await untilDialog(tabId, Promise.race([work, blocked])); }
  catch (error) { if (!(error instanceof BridgeError) || error.code !== E.dialogOpen) throw error; }
  finally { clearTimeout(timer); }
}

export async function attach(tabId: number, isCancelled?: () => boolean, known?: chrome.tabs.Tab, early = false): Promise<void> {
  if (isCancelled?.()) throw new BridgeError(E.notAttached, "Debugger attachment canceled");
  const existing = sessions.get(tabId);
  if (existing?.ready) {
    if (existing.releasing) {
      await existing.ready;
      return attach(tabId, isCancelled, known, early);
    }
    existing.early &&= early;
    existing.waiters?.push(isCancelled ?? (() => false));
    return existing.ready;
  }
  const session: Session = { network: {}, waiters: [], early };
  sessions.set(tabId, session);
  // Nobody is left waiting once the first caller and every caller that joined are canceled.
  const abandoned = () => !!isCancelled?.() && !!session.waiters?.every(cancelled => cancelled());
  const shouldRelease = () => abandoned() && sessions.get(tabId) === session;
  // A share's attachment this session took over: while that share still runs, giving up hands it back instead of detaching.
  let took: Borrowed | undefined;
  const handBack = () => {
    if (!took || borrowed.get(tabId) !== took || !took.users) return false;
    took.mine = true;
    took = undefined;
    return true;
  };
  const release = async () => {
    session.releasing = true;
    try {
      if (!handBack()) await chrome.debugger.detach({ tabId });
      if (sessions.get(tabId) === session) await forget(tabId);
      return true;
    } catch (error) {
      console.warn(error);
      return false;
    } finally { session.releasing = false; }
  };
  session.ready = (async () => {
    let attached = false;
    let created = false;
    // Listed but not in `sessions`: kept attached across a reload of this extension (src/run.ts). If attaching again
    // fails, Lair hears it as tab.detached (reattach_failed), since it still sees the tab as attached.
    // Read alongside, not before: a tab a page just opened may show a dialog within milliseconds (PROTOCOL 2.4).
    const restored = chrome.storage.session.get(STORE.attachedTabs).then(({ [STORE.attachedTabs]: listed }) =>
      Array.isArray(listed) && listed.includes(tabId), () => false);
    try {
      await waitForLayout(tabId, abandoned, known);
      if (shouldRelease()) { await forget(tabId); return; }
      try {
        const attaching = chrome.debugger.attach({ tabId }, "1.3");
        // Without waiting for the answer: from here on Chrome hands dialogs over, and a new page may open one any moment.
        chrome.debugger.sendCommand({ tabId }, "Page.enable").catch(() => {}); // setUp reports a failure
        await attaching;
        created = true;
      }
      catch (error) {
        if (!/already attached/i.test(String(error))) throw error;
        const lent = borrowed.get(tabId);
        if (lent?.mine) { lent.mine = false; took = lent; created = true; }
      }
      attached = true;
      if (created && shouldRelease() && await release()) return;
      await setUp(tabId, session);
      if (sessions.get(tabId) !== session) throw new Error("Debugger detached");
      await updateIds(STORE.attachedTabs, tabId, true);
    } catch (error) {
      if (sessions.get(tabId) === session) {
        if (attached && !handBack()) await chrome.debugger.detach({ tabId }).catch(() => {});
        if (sessions.get(tabId) === session) await forget(tabId);
        if (await restored) notifyDetach(tabId, "reattach_failed");
      } else if (created && !sessions.has(tabId) && !handBack()) {
        // tab.detach ran while this attach was pending; do not leave the new attachment behind.
        await chrome.debugger.detach({ tabId }).catch(() => {});
      }
      const blocked = error instanceof BridgeError && error.code === E.timeout;
      throw new BridgeError(E.attachFailed, String(error).slice(0, LIMITS.errorTextMaxChars), blocked ? { reason: "page_blocked" } : undefined);
    }
    if (created && shouldRelease()) await release();
  })().finally(() => { session.waiters = undefined; });
  return session.ready;
}

/** Undoes an early attach nothing has used. A command that comes meanwhile waits for this and attaches again. */
export async function releaseEarly(tabId: number, before: (tabId: number) => Promise<void>) {
  const session = sessions.get(tabId);
  if (!session?.early) return;
  session.releasing = true;
  session.ready = before(tabId).then(() => chrome.debugger.detach({ tabId })).catch(() => {}) // the tab may be gone
    .then(() => { if (sessions.get(tabId) === session) return forget(tabId); });
  await session.ready;
}

/** Waits for an attach of this tab that is still in progress (it may fail; that is fine here). */
export async function attachSettled(tabId: number) {
  await sessions.get(tabId)?.ready?.catch(() => {});
}

export async function ensureAttached(tabId: number, isCancelled?: () => boolean) {
  const tab = await getTab(tabId);
  await attach(tabId, isCancelled, tab);
  if (isCancelled?.()) throw new BridgeError(E.notAttached, "Debugger attachment canceled");
}

export function network(tabId: number, loaderId?: string): MainDocNetwork {
  const session = sessions.get(tabId);
  return session && (loaderId === undefined || session.loader === loaderId) ? session.network : {};
}
/** PROTOCOL 2.5 documentId of an attached tab without a CDP round trip; undefined before attach finishes. */
export function documentId(tabId: number): string | undefined { return sessions.get(tabId)?.document; }

export function onEvent(listener: Listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function onDetach(listener: (tabId: number, reason: string) => void) { detachListeners.add(listener); }
function notifyDetach(tabId: number, reason: string) {
  for (const listener of detachListeners) listener(tabId, reason);
}

let installed = false;
export function installDebugger(opened: (tabId: number, dialog: NonNullable<Session["dialog"]>) => void) {
  if (installed) return;
  installed = true;
  chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
    if (tabId === undefined) return;
    // A share's temporary attachment is gone too: the next share attaches again.
    const lent = borrowed.get(tabId);
    if (lent) { lent.mine = false; borrowed.delete(tabId); }
    void forget(tabId).catch(console.warn);
    notifyDetach(tabId, reason);
  });
  chrome.debugger.onEvent.addListener(({ tabId }, method, params) => {
    if (tabId === undefined) return;
    const p: Record<string, any> = params ?? {};
    const s = sessions.get(tabId);
    if (s) {
      if (method === "Page.javascriptDialogOpening") {
        s.dialog = { type: p.type, message: String(p.message).slice(0, LIMITS.errorTextMaxChars),
          defaultPrompt: p.defaultPrompt?.slice(0, LIMITS.errorTextMaxChars) };
        opened(tabId, s.dialog);
        for (const reject of s.interrupts ?? []) reject(new BridgeError(E.dialogOpen, s.dialog.message, s.dialog));
      } else if (method === "Page.javascriptDialogClosed") {
        delete s.dialog;
      } else if (method === "Runtime.consoleAPICalled" || method === "Runtime.exceptionThrown") {
        const lines = s.lines ??= [];
        const exception = p.exceptionDetails;
        const text = exception ? exception.exception?.description ?? exception.text :
          p.args.slice(0, LIMITS.consoleArgs).map((arg: Record<string, unknown>) =>
            String(arg.value ?? arg.description ?? arg.type).slice(0, LIMITS.consoleChars)).join(" ");
        lines.push(((p.type ?? "error") + ": " + text).slice(0, LIMITS.consoleChars));
        if (lines.length > LIMITS.consoleLines) lines.shift();
      } else if (method === "Page.downloadWillBegin") {
        const items = s.downloads ??= [];
        items.push({ turnId: turns.get(tabId), guid: p.guid, name: p.suggestedFilename, state: "inProgress" });
        if (items.length > LIMITS.downloads) items.shift();
      } else if (method === "Page.downloadProgress") {
        const item = s.downloads?.find(item => item.guid === p.guid);
        if (item) item.state = p.state;
      }
      if (method === "Page.frameNavigated" && !p.frame.parentId) { s.frame = p.frame.id; s.document = p.frame.loaderId; }
      if (p.type === "Document" && p.frameId === s.frame) {
        if (method === "Network.requestWillBeSent") {
          const url: string = p.request.url;
          if (p.redirectResponse && s.request === p.requestId) s.network.redirectChain?.push(url);
          else s.network = { requestUrl: url, redirectChain: [url] };
          s.loader = p.loaderId;
          s.request = p.requestId;
        } else if (method === "Network.responseReceived" && p.requestId === s.request) {
          Object.assign(s.network, { finalUrl: p.response.url, status: p.response.status, headers: p.response.headers });
        }
      }
    }
    for (const listener of listeners) listener(tabId, method, p);
  });
}
