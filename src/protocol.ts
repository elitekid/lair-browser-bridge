// Wire types for docs/PROTOCOL.md (protocol 1). Keep in sync with the doc; the doc wins.

export const PROTOCOL_VERSION = 1;
export const HOST_NAME = "com.lair.browser_bridge";

/** Every method / event name in PROTOCOL 2. Use these instead of string literals. */
export const M = {
  hello: "hello",
  bridgeStatus: "bridge.status",
  tabsList: "tabs.list",
  tabsOpen: "tabs.open",
  tabsClose: "tabs.close",
  tabsActivate: "tabs.activate",
  tabAttach: "tab.attach",
  tabDetach: "tab.detach",
  tabsUpdated: "tabs.updated",
  tabsRemoved: "tabs.removed",
  tabsActivated: "tabs.activated",
  tabDetached: "tab.detached",
  pageNavigate: "page.navigate",
  pageBack: "page.back",
  pageForward: "page.forward",
  pageReload: "page.reload",
  pageRead: "page.read",
  pageScreenshot: "page.screenshot",
  pageClick: "page.click",
  pageType: "page.type",
  pagePress: "page.press",
  pageScroll: "page.scroll",
  pageHover: "page.hover",
  pageEvaluate: "page.evaluate",
  pageWait: "page.wait",
  pageSignals: "page.signals",
  pageUpload: "page.upload",
  pageSelect: "page.select",
  windowEnsure: "window.ensure",
  windowShow: "window.show",
  screencastStart: "screencast.start",
  screencastStop: "screencast.stop",
  screencastAck: "screencast.ack",
  screencastFrame: "screencast.frame",
  screencastStalled: "screencast.stalled",
  screencastStatus: "screencast.status",
  screencastEnded: "screencast.ended",
  inputMouse: "input.mouse",
  inputKey: "input.key",
  inputText: "input.text",
  agentPointer: "agent.pointer",
} as const;

/** Limits and timings from PROTOCOL 2–4. Single source; do not copy these numbers elsewhere. */
export const LIMITS = {
  requestTimeoutMs: 30_000, // 2.1 default response timeout
  timeoutGraceMs: 1_000, // dispatcher backstop past timeoutMs, so handlers with their own deadline answer first
  maxTimerMs: 2_147_483_647, // setTimeout fires at once above this; clamp every computed delay
  helloTimeoutMs: 10_000,
  readMaxChars: 40_000, // 2.5 page.read default
  readMaxElements: 1_500, // page.read: interactive elements collected
  readElementTextMax: 300, // page.read: text kept per element before compute trims it
  nameMaxChars: 200, // page.read: accessible name length
  errorTextMaxChars: 200, // page-derived text kept in error messages (AGENTS.md security)
  signalsTextSample: 2_000, // 2.7
  waitTimeoutMs: 10_000, // 2.5 page.wait default
  waitPollMs: 200,
  frameMaxBytes: 300_000, // 2.6 target per frame
  frameQualityStep: 10,
  frameQualityMin: 30,
  frameScaleStep: 0.75,
  frameMinWidth: 320,
  frameMinHeight: 200,
  ackWindow: 2, // 2.6 frames Lair may leave un-acked
  stallAfterMs: 1_500, // 2.6 no frame for this long → screenshot fallback
  shotIntervalMs: 1_000,
  shotTimeoutMs: 2_000,
  maxShotFailures: 2, // then screencast.stalled
  statusIntervalMs: 5_000, // screencast.status
  streamTickMs: 100,
  reconnectBaseMs: 1_000, // 4: 1, 2, 4, 8 … 30 s
  reconnectMaxMs: 30_000,
  keepaliveMinutes: 1,
  pointerMoveSteps: 8, // 2.6 AI pointer: mouseMoved steps before page.click / page.hover
  pointerMoveMs: 150, // 2.6 total time spread over those steps
  pointerHighlightMs: 600, // Overlay.highlightRect shown this long in the Chrome window
  pointerMarkPx: 20, // highlight square around a bare x,y target
  pointerCdpTimeoutMs: 1_000, // best-effort Overlay calls must not hold up the action
} as const;

/** Defaults for params (PROTOCOL 2.5, 2.6, 2.8). */
export const DEFAULTS = {
  screenshot: { format: "jpeg", quality: 70, maxWidth: 1600 },
  screencast: { maxWidth: 1280, maxHeight: 800, quality: 60, everyNthFrame: 1, maxFps: 15 },
  window: { width: 1280, height: 800 },
} as const;

// "document": documentId in results and expectOrigin/expectDocumentId checks (PROTOCOL 2.5); "activate": tabs.activate and
// tabs.activated; "ended": screencast.ended; "upload": page.upload; "select": page.select; "fields": type, autocomplete, multiple,
// draggable and hidden on PageElement (hidden file inputs included). Lair relies on these only when hello lists them (older extensions ignore the fields).
export const CAPABILITIES = ["tabs", "read", "screenshot", "screencast", "input", "evaluate", "document", "activate", "ended", "upload", "select", "fields"] as const;

/** Error codes (PROTOCOL 2.1). Use E.x in code instead of string literals. */
export const E = {
  unknownMethod: "unknown_method",
  badParams: "bad_params",
  noTab: "no_tab",
  notAttached: "not_attached",
  attachFailed: "attach_failed",
  refNotFound: "ref_not_found",
  timeout: "timeout",
  navigationFailed: "navigation_failed",
  cdpError: "cdp_error",
  busy: "busy",
  internal: "internal",
  documentChanged: "document_changed",
} as const;
export type ErrorCode = (typeof E)[keyof typeof E];

export type ReqMsg = { v: 1; type: "req"; id: string; method: string; params?: Record<string, unknown> };
export type ResOk = { v: 1; type: "res"; id: string; ok: true; result?: object };
export type ResErr = {
  v: 1;
  type: "res";
  id: string;
  ok: false;
  error: { code: ErrorCode; message: string; data?: object };
};
export type EvtMsg = { v: 1; type: "evt"; method: string; params?: Record<string, unknown> };
export type Msg = ReqMsg | ResOk | ResErr | EvtMsg;

/** Throw this from handlers; the dispatcher turns it into a `res` with ok:false. */
export class BridgeError extends Error {
  constructor(
    public code: ErrorCode,
    message: string,
    public data?: object,
  ) {
    super(message);
  }
}

export type TabInfo = {
  tabId: number;
  windowId: number;
  url: string;
  title: string;
  active: boolean;
  attached: boolean;
  lairOwned: boolean;
  status: "loading" | "complete";
  favIconUrl?: string;
};

export type Box = { x: number; y: number; w: number; h: number };

export type Point = { x: number; y: number };

/** PROTOCOL 2.6 agent.pointer action. */
export type PointerAction = "move" | "click" | "type" | "scroll" | "press";

export type PageElement = {
  ref: string;
  role: string;
  name: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  href?: string;
  type?: string; // input type, inputs only
  autocomplete?: string; // autocomplete attribute, lower-case, when present
  multiple?: true;
  draggable?: true; // draggable="true"
  hidden?: true; // not visible (with includeHidden false only file inputs come back this way)
  box: Box;
};

export type PageSignals = {
  url: string;
  finalUrl: string;
  status?: number;
  title: string;
  textSample: string;
  hasPasswordField: boolean;
  hasCaptchaFrame: boolean;
  responseHeaders?: Record<string, string>;
  redirectChain?: string[];
};

export type PageRead = {
  url: string;
  title: string;
  status?: number;
  documentId: string;
  text: string;
  truncated: boolean;
  elements: PageElement[];
  signals: PageSignals;
};

export type ScreencastMeta = {
  deviceWidth: number;
  deviceHeight: number;
  pageScaleFactor: number;
  offsetTop: number;
  scrollOffsetX: number;
  scrollOffsetY: number;
  timestamp?: number;
};

export type FrameSource = "screencast" | "screenshot";

export type StallReason = "hidden" | "minimized" | "unknown";

/** Popup-visible connection status (PROTOCOL 4). */
export type ConnState = "connecting" | "connected" | "app_not_running" | "host_missing" | "update_needed" | "disconnected";

/** CDP modifier bits: Alt=1, Ctrl=2, Meta=4, Shift=8. */
export const MOD = { Alt: 1, Control: 2, Meta: 4, Shift: 8 } as const;
export type ModifierName = keyof typeof MOD;

export type InputMouseParams = {
  tabId: number;
  kind: "move" | "down" | "up" | "wheel";
  x: number;
  y: number;
  button?: "left" | "right" | "middle" | "none";
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
  modifiers?: number;
};

export type InputKeyParams = {
  tabId: number;
  kind: "down" | "up";
  key: string;
  code: string;
  text?: string;
  modifiers?: number;
};

// ---- Internal contract between the transport (src/native.ts), the handlers (src/handlers/*) and the popup ----

/** Sends an `evt` to Lair. Safe to call while disconnected (the message is dropped). */
export type Emit = (method: string, params?: Record<string, unknown>) => void;

/** A request handler. Return value becomes `result` (undefined → {}). Throw BridgeError for protocol errors. */
/** `expired()` turns true once the dispatcher has answered `timeout`: work that would outlive the answer (a stream) checks it. */
export type MethodHandler = (params: any, expired?: () => boolean) => Promise<object | undefined | void>;

/** An event handler for evt messages from Lair (input.*, screencast.ack). Must not throw. */
export type EventHandler = (params: any) => void;

export type Handlers = {
  methods: Record<string, MethodHandler>;
  events: Record<string, EventHandler>;
  /** Called when the link to Lair is lost (port closed or app not running): stop streams and timers. */
  reset: () => void;
};

/** Built by src/handlers/index.ts: `createHandlers(emit)`. */
export type CreateHandlers = (emit: Emit) => Handlers;

/** chrome.storage.session keys shared with the popup. */
export const STORE = {
  /** ConnState */
  status: "status",
  /** { protocol?: number; appVersion?: string; need?: number; lastError?: string } */
  statusDetail: "statusDetail",
  /** number[] — tab ids Lair opened (TabInfo.lairOwned) */
  ownedTabs: "ownedTabs",
  /** number[] — tab ids the debugger is attached to by this extension */
  attachedTabs: "attachedTabs",
  /** number | null — Lair dedicated window id */
  lairWindowId: "lairWindowId",
  /** number | null — the blank tab window.ensure created, reused once by tabs.open */
  lairInitialTabId: "lairInitialTabId",
  /** string — random per browser start (hello browser.sessionId, PROTOCOL 2.3) */
  sessionId: "sessionId",
} as const;

/** chrome.storage.local keys (kept across browser restarts). */
export const LOCAL_STORE = {
  /** string — random per profile install (hello browser.instanceId, PROTOCOL 2.3) */
  instanceId: "instanceId",
} as const;
