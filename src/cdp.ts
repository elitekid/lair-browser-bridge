import type { MainDocNetwork } from "./compute/signals";
import { BridgeError, E, LIMITS, STORE } from "./protocol";

type Listener = (tabId: number, method: string, params: Record<string, any>) => void;
type Session = {
  frame?: string; loader?: string; request?: string; network: MainDocNetwork;
  /** Main frame loaderId (PROTOCOL 2.5 documentId), kept from attach and Page.frameNavigated. */
  document?: string;
  ready?: Promise<void>; shared?: boolean; releasing?: boolean;
};
const sessions = new Map<number, Session>();
const listeners = new Set<Listener>();
const detachListeners = new Set<(tabId: number, reason: string) => void>();
let writes = Promise.resolve();

export function updateIds(key: string, id: number, add: boolean) {
  const write = writes.then(async () => {
    const stored = await chrome.storage.session.get(key);
    const previous = stored[key];
    const ids = new Set<number>(Array.isArray(previous) ? previous : []);
    if (ids.has(id) === add) return;
    if (add) ids.add(id);
    else ids.delete(id);
    await chrome.storage.session.set({ [key]: [...ids] });
  });
  writes = write.catch(console.warn);
  return write;
}

export async function getTab(id: number) {
  try { return await chrome.tabs.get(id); }
  catch (error) { throw new BridgeError(E.noTab, String(error).slice(0, LIMITS.errorTextMaxChars)); }
}

export async function send<T = Record<string, any>>(
  tabId: number, method: string, params: object = {}, timeoutMs: number = LIMITS.requestTimeoutMs,
  trackCompletion?: (completion: Promise<unknown>) => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new BridgeError(E.timeout, method)), timeoutMs);
    });
    const command = chrome.debugger.sendCommand({ tabId }, method, params);
    trackCompletion?.(command);
    return await Promise.race([command, timeout]) as T;
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    const message = (error instanceof Error ? error.message : String(error)).slice(0, LIMITS.errorTextMaxChars);
    if (/no tab with|target closed/i.test(message)) throw new BridgeError(E.noTab, message);
    if (/not attached|detached/i.test(message)) throw new BridgeError(E.notAttached, message);
    throw new BridgeError(E.cdpError, message, { cdp: message });
  } finally { clearTimeout(timer); }
}

export function forget(tabId: number) {
  sessions.delete(tabId);
  return updateIds(STORE.attachedTabs, tabId, false);
}

export async function attach(tabId: number, isCancelled?: () => boolean): Promise<void> {
  if (isCancelled?.()) throw new BridgeError(E.notAttached, "Debugger attachment canceled");
  const existing = sessions.get(tabId);
  if (existing?.ready) {
    if (existing.releasing) {
      await existing.ready;
      return attach(tabId, isCancelled);
    }
    existing.shared = true;
    return existing.ready;
  }
  const session: Session = { network: {} };
  sessions.set(tabId, session);
  const shouldRelease = () => !session.shared && isCancelled?.() && sessions.get(tabId) === session;
  const release = async () => {
    session.releasing = true;
    try {
      await chrome.debugger.detach({ tabId });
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
    try {
      try {
        await chrome.debugger.attach({ tabId }, "1.3");
        created = true;
      }
      catch (error) { if (!/already attached/i.test(String(error))) throw error; }
      attached = true;
      if (created && shouldRelease() && await release()) return;
      await send(tabId, "Page.enable");
      await send(tabId, "Page.setLifecycleEventsEnabled", { enabled: true });
      await send(tabId, "Network.enable");
      const tree = await send(tabId, "Page.getFrameTree");
      session.frame ??= tree.frameTree.frame.id;
      session.document ??= tree.frameTree.frame.loaderId;
      if (sessions.get(tabId) !== session) throw new Error("Debugger detached");
      await updateIds(STORE.attachedTabs, tabId, true);
    } catch (error) {
      if (sessions.get(tabId) === session) {
        if (attached) await chrome.debugger.detach({ tabId }).catch(() => {});
        if (sessions.get(tabId) === session) await forget(tabId);
      }
      throw new BridgeError(E.attachFailed, String(error).slice(0, LIMITS.errorTextMaxChars));
    }
    if (created && shouldRelease()) await release();
  })();
  return session.ready;
}

export async function ensureAttached(tabId: number, isCancelled?: () => boolean) {
  await getTab(tabId);
  await attach(tabId, isCancelled);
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

let installed = false;
export function installDebugger() {
  if (installed) return;
  installed = true;
  chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
    if (tabId === undefined) return;
    void forget(tabId).catch(console.warn);
    for (const listener of detachListeners) listener(tabId, reason);
  });
  chrome.debugger.onEvent.addListener(({ tabId }, method, params) => {
    if (tabId === undefined) return;
    const p: Record<string, any> = params ?? {};
    const s = sessions.get(tabId);
    if (s) {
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
