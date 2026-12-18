// Native Messaging transport (PROTOCOL 1, 2.1–2.3, 4): port lifecycle, dispatch, hello, reconnect.

import type { Handlers } from "./protocol";
import { LOCAL_STORE, STORE } from "./protocol";
import { backoffMs } from "./compute/misc";
import { identifyBrowser, type BrowserIdentity } from "./compute/browser";
import { restoreRunOnce } from "./run";
import type { ConnState, EvtMsg, Msg, ReqMsg, ResErr, ResOk } from "./protocol";
import { BridgeError, CAPABILITIES, E, HOST_NAME, LIMITS, M, PROTOCOL_VERSION } from "./protocol";

export const KEEPALIVE_ALARM = "lair-bridge-keepalive";
const HELLO_ID_PREFIX = "h";
const REQUEST_ID_PREFIX = "r";
/** Methods that enforce timeoutMs themselves (src/handlers/page.ts). */
const OWN_DEADLINE = new Set<string>([M.pageWait, M.pageNavigate]);

type StatusDetail = { protocol?: number; appVersion?: string; need?: number; lastError?: string };
type Pending = { resolve: (m: ResOk | ResErr | null) => void; timer: ReturnType<typeof setTimeout> };

/** PROTOCOL 2.3 browser.instanceId (per profile install, local storage) and sessionId (per browser start, session storage). */
let browserIdsOnce: Promise<{ instanceId: string; sessionId: string }> | undefined;
function browserIds() {
  browserIdsOnce ??= (async () => {
    // A reload of this extension within the same browser run keeps the sessionId and Lair's tabs (src/run.ts).
    await restoreRunOnce();
    const pick = async (area: chrome.storage.StorageArea, key: string) => {
      const value = (await area.get(key))[key];
      if (typeof value === "string" && value) return value;
      const fresh = crypto.randomUUID();
      await area.set({ [key]: fresh });
      return fresh;
    };
    const [instanceId, sessionId] = await Promise.all([
      pick(chrome.storage.local, LOCAL_STORE.instanceId), pick(chrome.storage.session, STORE.sessionId)]);
    return { instanceId, sessionId };
  })();
  browserIdsOnce.catch(() => { browserIdsOnce = undefined; });
  return browserIdsOnce;
}

async function readBrowser(): Promise<{ identity: BrowserIdentity; windows: number }> {
  const uad = (navigator as any).userAgentData as
    | { brands?: { brand: string; version: string }[]; getHighEntropyValues?: (h: string[]) => Promise<any> }
    | undefined;
  const [fullVersionList, windows] = await Promise.all([
    Promise.resolve().then(() => uad?.getHighEntropyValues?.(["fullVersionList"])).then(v => v?.fullVersionList, () => undefined),
    chrome.windows.getAll().catch(() => []),
  ]);
  const identity = identifyBrowser({
    brands: (uad?.brands ?? []).map(b => b.brand), fullVersionList, userAgent: navigator.userAgent,
    braveApi: !!(navigator as any).brave, vivaldiWindow: windows.some(w => "vivExtData" in w),
  });
  return { identity, windows: windows.length };
}

/** PROTOCOL 2.3 browser name and versions. Kept once a window answered (Vivaldi is told apart only by its windows). */
let browserOnce: Promise<BrowserIdentity> | undefined;
export function detectBrowser(): Promise<BrowserIdentity> {
  if (browserOnce) return browserOnce;
  const run: Promise<BrowserIdentity> = readBrowser().then(({ identity, windows }) => {
    if (!windows && browserOnce === run) browserOnce = undefined; // no window yet: look again next time
    return identity;
  });
  browserOnce = run;
  return run;
}

async function detectPlatform(): Promise<"mac" | "win" | "linux"> {
  const { os } = await chrome.runtime.getPlatformInfo();
  return os === "mac" ? "mac" : os === "win" ? "win" : "linux";
}

export class NativeLink {
  private port: chrome.runtime.Port | null = null;
  private handlers: Handlers | null = null;
  private pending = new Map<string, Pending>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private seq = 0;
  private helloInFlight = false;
  private helloBlocked = false; // update_needed: no more hello until reconnect
  private lastHelloId: string | null = null; // the hello the host may re-send to a reconnecting Lair
  /** Bumped whenever the link to a Lair instance ends (port closed or app not running).
   *  A request answers only if the epoch it arrived in is still current. */
  private epoch = 0;
  private status: ConnState = "disconnected";
  private detail: StatusDetail = {};

  /** Bound, so it can be passed straight to createHandlers(link.emit). */
  emit = (method: string, params?: Record<string, unknown>): void => {
    const msg: EvtMsg = { v: 1, type: "evt", method };
    if (params !== undefined) msg.params = params;
    this.send(msg);
  };

  /** Lair answered hello on the current port. */
  connected = (): boolean => !!this.port && this.status === "connected";

  setHandlers(h: Handlers): void {
    this.handlers = h;
  }

  /** Connect if there is no port and no reconnect pending. */
  ensure(): void {
    if (this.port || this.reconnectTimer) return;
    this.connect();
  }

  /** Create the keepalive alarm if missing. */
  async ensureAlarm(): Promise<void> {
    try {
      if (!(await chrome.alarms.get(KEEPALIVE_ALARM))) chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: LIMITS.keepaliveMinutes });
    } catch (e) {
      console.warn("[lair-bridge] alarm setup failed", e);
    }
  }

  /** Keepalive tick: reconnect if needed, retry hello if we are connected to the app without a hello ok. */
  keepalive(): void {
    this.ensure();
    if (this.port && this.status === "connecting") void this.hello();
  }

  /** Extension -> Lair request other than hello (PROTOCOL 2.1, 2.9). Throws BridgeError: the error Lair answered,
   *  timeout, or not_attached when there is no live link to Lair. */
  request = async (method: string, params: object, timeoutMs: number): Promise<Record<string, unknown>> => {
    if (!this.port || this.status !== "connected") throw new BridgeError(E.notAttached, "Lair is not connected");
    const id = `${REQUEST_ID_PREFIX}${++this.seq}`;
    const reply = new Promise<ResOk | ResErr | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(null);
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
    });
    if (!this.send({ v: 1, type: "req", id, method, params: params as Record<string, unknown> })) {
      clearTimeout(this.pending.get(id)?.timer);
      this.pending.delete(id);
      throw new BridgeError(E.notAttached, "Lair is not connected");
    }
    const res = await reply;
    if (!res && !this.pending.has(id) && this.status !== "connected") throw new BridgeError(E.notAttached, "Lair went away");
    if (!res) throw new BridgeError(E.timeout, `${method} got no answer`);
    if (!res.ok) throw new BridgeError(res.error.code, String(res.error.message ?? "").slice(0, LIMITS.errorTextMaxChars));
    return (res.result ?? {}) as Record<string, unknown>;
  };

  private resetHandlers(): void {
    this.epoch++;
    try {
      this.handlers?.reset();
    } catch (e) {
      console.warn("[lair-bridge] handler reset failed", e);
    }
  }

  // ---- state ----

  private setStatus(status: ConnState, patch: Partial<StatusDetail> | null = null): void {
    const prev = this.status;
    this.status = status;
    if (patch) this.detail = { ...this.detail, ...patch };
    if (prev !== status) console.info(`[lair-bridge] status ${prev} -> ${status}`, this.detail);
    chrome.storage.session
      .set({ [STORE.status]: this.status, [STORE.statusDetail]: this.detail })
      .catch((e) => console.warn("[lair-bridge] storage write failed", e));
  }

  // ---- connection ----

  private connect(): void {
    this.helloBlocked = false;
    this.lastHelloId = null;
    this.helloInFlight = false;
    this.setStatus("connecting");
    let port: chrome.runtime.Port;
    try {
      port = chrome.runtime.connectNative(HOST_NAME);
    } catch (e) {
      this.onDisconnected(null, e instanceof Error ? e.message : String(e));
      return;
    }
    this.port = port;
    port.onMessage.addListener((m: unknown) => {
      if (this.port === port) this.onMessage(m);
    });
    port.onDisconnect.addListener(() => {
      const err = chrome.runtime.lastError?.message; // read inside the listener
      if (this.port === port) this.onDisconnected(port, err);
    });
    void this.hello();
  }

  private onDisconnected(_port: chrome.runtime.Port | null, err?: string): void {
    this.port = null;
    this.helloInFlight = false;
    this.resetHandlers();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.resolve(null);
    }
    this.pending.clear();
    const low = (err ?? "").toLowerCase();
    const missing =
      low.includes("native messaging host not found") ||
      low.includes("access to the specified native messaging host is forbidden");
    this.setStatus(missing ? "host_missing" : "disconnected", { lastError: err });
    const delay = backoffMs(this.attempt++);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.ensure();
    }, delay);
  }

  // ---- sending ----

  private send(msg: Msg): boolean {
    const port = this.port;
    if (!port) return false;
    try {
      port.postMessage(msg);
      return true;
    } catch {
      return false; // port gone: drop
    }
  }

  private respondOk(epoch: number, id: string, result?: object | void): void {
    if (epoch !== this.epoch) return; // asked by a Lair that is gone
    this.send({ v: 1, type: "res", id, ok: true, result: result ?? {} });
  }

  private respondErr(epoch: number, id: string, code: ResErr["error"]["code"], message: string, data?: object): void {
    if (epoch !== this.epoch) return;
    const error: ResErr["error"] = { code, message };
    if (data !== undefined) error.data = data;
    this.send({ v: 1, type: "res", id, ok: false, error });
  }

  // ---- receiving ----

  private onMessage(raw: unknown): void {
    const m = raw as Partial<Msg> | null;
    if (!m || typeof m !== "object" || m.v !== 1) return;
    if (m.type === "req") void this.onRequest(m as ReqMsg);
    else if (m.type === "evt") this.onEvent(m as EvtMsg);
    else if (m.type === "res") {
      const id = (m as ResOk).id;
      const p = this.pending.get(id);
      if (!p) {
        // The host re-sends the last hello when Lair reconnects, so an answer to an
        // already timed-out hello can arrive late. Accept it as the hello result.
        // Only the latest hello counts, and only while not connected: an older answer must not undo a newer one.
        if (typeof id === "string" && id === this.lastHelloId && this.status !== "connected") {
          this.onHelloResult(m as ResOk | ResErr);
        }
        return;
      }
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.resolve(m as ResOk | ResErr);
    }
  }

  private async onRequest(req: ReqMsg): Promise<void> {
    const epoch = this.epoch;
    const fn = this.handlers?.methods[req.method];
    if (!fn) {
      // One-way messages (screencast.ack, input.*) may also come as req: handle them, send no response (PROTOCOL 2.6).
      const evt = this.handlers?.events[req.method];
      if (evt) return this.onEvent({ v: 1, type: "evt", method: req.method, params: req.params });
      return this.respondErr(epoch, req.id, E.unknownMethod, `unknown method: ${req.method}`);
    }
    const t = req.params?.timeoutMs;
    // page.wait / page.navigate keep their own deadline (they answer {matched:false} or a timeout themselves), so
    // this timer only backstops them after a grace. Every other method answers timeout at timeoutMs (PROTOCOL 2.1).
    const base = typeof t === "number" && t > 0 ? t : LIMITS.requestTimeoutMs;
    const timeoutMs = Math.min(LIMITS.maxTimerMs, OWN_DEADLINE.has(req.method) ? base + LIMITS.timeoutGraceMs : base);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const result = await Promise.race([
        fn(req.params ?? {}, () => timedOut),
        new Promise<never>((_, rej) => {
          timer = setTimeout(() => (timedOut = true, rej(new BridgeError(E.timeout, `${req.method} timed out after ${timeoutMs}ms`))), timeoutMs);
        }),
      ]);
      this.respondOk(epoch, req.id, result);
    } catch (e) {
      if (e instanceof BridgeError) this.respondErr(epoch, req.id, e.code, e.message, e.data);
      else {
        const msg = (e instanceof Error ? e.message : String(e)).slice(0, LIMITS.errorTextMaxChars);
        this.respondErr(epoch, req.id, E.internal, msg);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private onEvent(evt: EvtMsg): void {
    if (evt.method === M.bridgeStatus) {
      const app = evt.params?.app;
      if (app === "not_running") {
        this.setStatus("app_not_running");
        this.resetHandlers(); // the host drops our messages until Lair is back
      }
      else if (app === "connected") {
        // A (possibly updated) Lair came back on the same host port: negotiate again.
        this.helloBlocked = false;
        if (this.status === "app_not_running" || this.status === "update_needed") this.setStatus("connecting");
        void this.hello();
      }
      return;
    }
    const fn = this.handlers?.events[evt.method];
    if (!fn) return;
    try {
      fn(evt.params ?? {});
    } catch (e) {
      console.warn("[lair-bridge] event handler failed", evt.method, e);
    }
  }

  // ---- hello (PROTOCOL 2.3) ----

  private async hello(): Promise<void> {
    if (this.helloInFlight || this.helloBlocked || !this.port) return;
    this.helloInFlight = true;
    const port = this.port;
    try {
      const [detected, ids, platform, fileAccess] = await Promise.all([detectBrowser(), browserIds(), detectPlatform(),
        chrome.extension.isAllowedFileSchemeAccess()]);
      const browser = { ...detected, ...ids };
      if (this.port !== port) return;
      const id = `${HELLO_ID_PREFIX}${++this.seq}`;
      this.lastHelloId = id;
      const reply = new Promise<ResOk | ResErr | null>((resolve) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          resolve(null);
        }, LIMITS.helloTimeoutMs);
        this.pending.set(id, { resolve, timer });
      });
      const sent = this.send({
        v: 1,
        type: "req",
        id,
        method: M.hello,
        params: {
          protocol: PROTOCOL_VERSION,
          extensionVersion: chrome.runtime.getManifest().version,
          browser,
          platform,
          // Chrome refuses DOM.setFileInputFiles unless the user allowed file URL access for this extension.
          capabilities: CAPABILITIES.filter(name => name !== "upload" || fileAccess),
          fileAccess,
        },
      });
      const res = sent ? await reply : null;
      if (this.port !== port || !res) return; // timeout / gone: keep status, retry on next trigger
      this.onHelloResult(res);
    } finally {
      this.helloInFlight = false;
    }
  }

  private onHelloResult(res: ResOk | ResErr): void {
    if (res.ok) {
      const r = (res.result ?? {}) as { protocol?: number; appVersion?: string };
      this.attempt = 0;
      this.detail = {};
      this.setStatus("connected", { protocol: r.protocol, appVersion: r.appVersion });
    } else if (res.error.code === E.badParams && typeof (res.error.data as any)?.need === "number") {
      this.helloBlocked = true;
      this.setStatus("update_needed", { need: (res.error.data as any).need });
    } else {
      console.warn("[lair-bridge] hello rejected", res.error.code);
    }
  }
}
