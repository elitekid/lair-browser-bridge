// Wire types for docs/PROTOCOL.md (protocol 1). Keep in sync with the doc; the doc wins.

export const PROTOCOL_VERSION = 1;
export const HOST_NAME = "com.lair.browser_bridge";

/** Every method / event name in PROTOCOL 2. Use these instead of string literals. */
export const M = {
  hello: "hello",
  bridgeStatus: "bridge.status",
  pageDialog: "page.dialog",
  dialogOpening: "page.dialogOpening",
  pageConsole: "page.console",
  share: "share",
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
  inputFailed: "input.failed",
  agentPointer: "agent.pointer",
} as const;

/** Popup → service worker messages (chrome.runtime, never on the Native Messaging wire). */
export const POPUP = {
  /** { method, tabId } — the popup's Disconnect: let go of the tab like the debugging bar's Cancel (PROTOCOL 2.4). */
  stopTab: "popup.stopTab",
} as const;

/** Limits and timings from PROTOCOL 2–4. Single source; do not copy these numbers elsewhere. */
export const MARK_GROUP = { title: "Lair", color: "blue" } as const;
export const MARK_COLOR = "#1a73e8";

export const LIMITS = {
  markRenewMs: 4_000,
  markExpireMs: 12_000,
  markCdpTimeoutMs: 1_000,
  markIdleMs: 1_200, // 3 in-use mark: glow stays this long after the last AI input
  markGlowInMs: 300,
  markGlowOutMs: 600,
  markRippleMs: 650,
  consoleLines: 100, // 2.4 page.console: lines kept per tab
  windowOpenMatchMs: 1000, // 2.4 conversation of a new tab: how long a Page.windowOpen waits for its tab
  consoleChars: 1000, // 2.4 page.console: characters per line
  consoleArgs: 20, // 2.4 page.console: arguments of one console call that are written out
  windowOpens: 16, // 2.4 conversation of a new tab: Page.windowOpen events kept for matching
  downloads: 50, // 2.4 TabInfo.downloads: kept per tab
  shareTimeoutMs: 10_000, // 2.9 Lair answers share at once
  shareTextMaxChars: 200_000, // 2.9 selection markdown
  shareHeadingMaxChars: 300,
  shareLinkTextMaxChars: 500,
  shareImageMaxSide: 1_568, // 2.9 longer side of image and screenshot
  shareImageMaxBase64: 5_000_000, // 2.9 base64 characters of image.data; above this it is drawn again as jpeg
  shareImageFetchMaxBytes: 30_000_000, // largest source image read from the page
  shareBadgeMs: 3_000, // toolbar badge after a share
  shareFailureShowMs: 60_000, // the popup shows the last share failure this long
  requestTimeoutMs: 30_000, // 2.1 default response timeout
  timeoutGraceMs: 1_000, // dispatcher backstop past timeoutMs, so handlers with their own deadline answer first
  maxTimerMs: 2_147_483_647, // setTimeout fires at once above this; clamp every computed delay
  helloTimeoutMs: 10_000,
  readMaxChars: 40_000, // 2.5 page.read default
  readMaxElements: 1_500, // page.read: interactive elements collected
  readElementTextMax: 300, // page.read: text kept per element before compute trims it
  nameMaxChars: 200, // page.read: accessible name length
  errorTextMaxChars: 200, // page-derived text kept in error messages (AGENTS.md security)
  shotHeaderChars: 4096, // base64 characters read for an image's size (PNG IHDR, JPEG SOF) before deciding to decode
  /** How long a capture still has once the page navigated mid-shot (PROTOCOL 2.5). */
  shotNavigationMs: 1_000,
  /** How long after a full-page shot frames are still dropped: strip frames can arrive late (PROTOCOL 2.6). */
  shotSettleMs: 300,
  shotTileMaxPx: 16_384, // 2.5 full-page shot: device px per capture, each side; Chrome repeats the page beyond it
  shotMaxSide: 65_500, // 2.5 full-page shot: longer side of the output image (JPEG encoder limit)
  shotMaxPixels: 268_435_456, // 2.5 full-page shot: output area (canvas limit)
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
  layoutWaitMs: 3_000, // first attach waits this long at most for a tab still 0 px wide (Vivaldi lays new tabs out late)
  layoutPollMs: 100,
  attachSetupMs: 25_000, // 2.4 attach: a page that answers nothing for this long is blocked (attach_failed page_blocked); under requestTimeoutMs, so Lair still hears it
} as const;

/** Defaults for params (PROTOCOL 2.5, 2.6, 2.8). */
export const DEFAULTS = {
  screenshot: { format: "jpeg", quality: 70, maxWidth: 1600 },
  screencast: { maxWidth: 1280, maxHeight: 800, quality: 60, everyNthFrame: 1, maxFps: 15 },
  window: { width: 1280, height: 800 },
} as const;

// "document": documentId in results and expectOrigin/expectDocumentId checks (PROTOCOL 2.5); "activate": tabs.activate and
// tabs.activated; "ended": screencast.ended; "upload": page.upload; "select": page.select; "fields": type, autocomplete, multiple,
// draggable and hidden on PageElement (hidden file inputs included); "field": expectField on page.type and page.select; "values": page.type sets and reads back date, time, color and range inputs; "readSelector": selector on page.read. Lair relies on these only when hello lists them (older extensions ignore the fields).
export const CAPABILITIES = ["tabs", "read", "screenshot", "screencast", "input", "evaluate", "document", "activate", "ended", "upload", "select", "fields", "field", "values", "readSelector"] as const;

/** Error codes (PROTOCOL 2.1). Use E.x in code instead of string literals. */
export const E = {
  dialogOpen: "dialog_open",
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
  fieldChanged: "field_changed",
  shareFailed: "share_failed",
  lairNotReady: "lair_not_ready",
  tabHidden: "tab_hidden",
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
  /** PROTOCOL 2.4: the tab whose Page.windowOpen opened this one */
  openerTabId?: number;
};

export type Box = { x: number; y: number; w: number; h: number };

export type Point = { x: number; y: number };

/** PROTOCOL 2.6 agent.pointer action. */
export type PointerAction = "move" | "click" | "type" | "scroll" | "press";

/** PROTOCOL 2.5 expectField on page.type and page.select: PageRead type and autocomplete of the target ("" = absent). */
export type FieldExpect = { type?: string; autocomplete?: string };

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
/** PROTOCOL 2.4 conversation of a tab; transferred: a user tab handed to that conversation. */
export type TabAssignments = Record<number, { conversation: string; transferred?: boolean }>;

/** PROTOCOL 2.9 share params. */
export type ShareKind = "selection" | "image" | "link" | "page" | "screenshot";
export type Share = {
  kind: ShareKind; tabId: number; url: string; title: string;
  markdown?: string; heading?: string; truncated?: boolean;
  link?: { url: string; text: string };
  image?: { mime: string; data: string; width: number; height: number; alt?: string; src?: string };
};
/** Why a share did not reach Lair; the popup shows it (STORE.shareFailure). */
export type ShareFailure = "not_connected" | "unsupported" | "empty" | "old_lair" | "not_ready" | "failed";

export const STORE = {
  /** ConnState */
  status: "status",
  /** { protocol?: number; appVersion?: string; need?: number; lastError?: string } */
  statusDetail: "statusDetail",
  /** TabAssignments — conversation per tab (PROTOCOL 2.4) */
  assignments: "assignments",
  /** { reason: ShareFailure; at: number } — the last share that failed (PROTOCOL 2.9), cleared by the next success */
  shareFailure: "shareFailure",
  /** Record<tabId, parent tabId> — TabInfo.openerTabId (PROTOCOL 2.4) */
  openers: "openers",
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
  /** RunSnapshot (src/compute/run.ts) — sessionId, Lair's tabs with debugger target ids, Lair window id; brought back
   * after a reload or update of this extension in the same browser run (PROTOCOL 2.3 sessionId, 4) */
  run: "run",
} as const;
