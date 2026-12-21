// PROTOCOL 3 in-use mark. Debugger sessions never start here.
import { attachSettled, onEvent, pageState } from "../cdp";
import { captureVisibility, markPage, markPulse, unmarkPage } from "../injected/mark";
import { LIMITS, MARK_COLOR, STORE, type Point } from "../protocol";
import { freshRun, restoreRunOnce } from "../run";
import { invoke } from "./page";
import { ungroupOldLairGroups } from "./window";

const ignore = () => {};
const marked = new Set<number>();
const detaching = new WeakSet<object>();
const pending = new Map<number, Promise<void>>();
const pulses = new Map<number, Point | undefined>();
let timer: ReturnType<typeof setInterval> | undefined;

function serial(id: number, task: () => Promise<void>) {
  const done = (pending.get(id) ?? Promise.resolve()).then(task).catch(ignore);
  pending.set(id, done);
  void done.then(() => { if (pending.get(id) === done) pending.delete(id); });
  return done;
}

function live(id: number) {
  const session = pageState(id);
  return session && !session.waiters && !session.releasing && !detaching.has(session);
}

// No user activation from a periodic decoration. Dialogs, navigation and detach can all interrupt evaluation.
function evaluate<A>(id: number, fn: (arg: A) => void, arg: A) {
  return invoke(id, fn, arg, LIMITS.markCdpTimeoutMs, false).catch(ignore);
}

async function renew(id: number) {
  if (!marked.has(id) || !pageState(id)) return;
  await attachSettled(id);
  if (marked.has(id) && live(id)) await evaluate(id, markPage, {
    label: chrome.i18n.getMessage("pageMarkLabel"), color: MARK_COLOR, expireMs: LIMITS.markExpireMs,
    timing: { idleMs: LIMITS.markIdleMs, glowInMs: LIMITS.markGlowInMs, glowOutMs: LIMITS.markGlowOutMs,
      rippleMs: LIMITS.markRippleMs },
  });
}

/** Right after an AI input reaches the page (PROTOCOL 3): glow, and a ripple at `point` for a click. Not awaited by
 * the caller's result; queued behind renewals so it never runs before the mark exists or during a capture swap. */
export function markActivity(id: number, point?: Point) {
  if (!marked.has(id) || !live(id)) return;
  // One waiting pulse per tab: a page that is slow to evaluate gets the latest input, not a queue of them.
  const queued = pulses.has(id);
  pulses.set(id, point ?? pulses.get(id));
  if (queued) return;
  void serial(id, async () => {
    const at = pulses.get(id);
    pulses.delete(id);
    if (marked.has(id) && live(id)) await evaluate(id, markPulse, { x: at?.x ?? null, y: at?.y ?? null });
  });
}

export async function beforeDetach(id: number) {
  const session = pageState(id);
  if (!session) return;
  detaching.add(session);
  if (!marked.has(id) && !pending.has(id)) return;
  // Include the queue wait in the detach deadline. Never remove a later session's decoration.
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const removal = serial(id, async () => {
    if (session === pageState(id)) await evaluate(id, unmarkPage, null);
  });
  try {
    await Promise.race([removal, new Promise<void>(resolve => {
      timeout = setTimeout(resolve, LIMITS.markCdpTimeoutMs);
    })]);
  } finally {
    clearTimeout(timeout);
  }
}

export async function withoutMark<T>(id: number, capture: () => Promise<T>): Promise<T> {
  if (!marked.has(id) || !live(id)) return capture();
  const session = pageState(id);
  const visibility = (hide: boolean) => serial(id, async () => {
    if (session === pageState(id) && live(id)) await evaluate(id, captureVisibility, hide);
  });
  await visibility(true);
  try {
    return await capture();
  } finally {
    await visibility(false);
  }
}

function updateTimer() {
  if (!marked.size) {
    clearInterval(timer);
    timer = undefined;
  } else {
    timer ??= setInterval(() => {
      for (const id of marked) if (live(id)) void serial(id, () => renew(id));
    }, LIMITS.markRenewMs);
  }
}

let connected: boolean | undefined;
let attached = new Set<number>();
let firstConnection = false;

async function reconcile() {
  if (connected === undefined) return;
  if (connected && firstConnection) {
    firstConnection = false;
    await ungroupOldLairGroups();
  }
  const wanted = connected ? attached : new Set<number>();
  for (const id of [...marked]) {
    if (wanted.has(id)) continue;
    marked.delete(id);
    void serial(id, async () => {
      if (live(id)) await evaluate(id, unmarkPage, null);
    });
  }
  for (const id of wanted) {
    if (marked.has(id)) continue;
    marked.add(id);
    void serial(id, () => renew(id));
  }
  updateTimer();
}

function read(values: Record<string, unknown>) {
  const status = values[STORE.status];
  if (typeof status === "string" && status !== "connecting") connected = status === "connected";
  const ids = values[STORE.attachedTabs];
  if (STORE.attachedTabs in values) attached = new Set(Array.isArray(ids) ? ids : []);
  return reconcile();
}

async function start() {
  const [initial] = await Promise.all([chrome.storage.session.get([STORE.status, STORE.attachedTabs]), restoreRunOnce()]);
  firstConnection = freshRun;
  if (freshRun) await ungroupOldLairGroups();
  await read(initial);
}

// Worker-lifetime listeners. Replay changes in order after startup, including a short connected -> connecting.
export function installMarks() {
  let ready = start().catch(ignore);
  chrome.storage.session.onChanged.addListener(changes => {
    const status = changes[STORE.status], tabs = changes[STORE.attachedTabs];
    if (!status && !tabs) return;
    const values = { [STORE.status]: status?.newValue, ...(tabs && { [STORE.attachedTabs]: tabs.newValue }) };
    ready = ready.then(() => read(values)).catch(ignore);
  });
  chrome.tabs.onRemoved.addListener(id => {
    void ready.then(() => {
      attached.delete(id);
      marked.delete(id);
      updateTimer();
    });
  });
  onEvent((id, method, params) => {
    if (marked.has(id) && (method === "Page.domContentEventFired" ||
        (method === "Page.frameNavigated" && !params.frame?.parentId))) void serial(id, () => renew(id));
  });
}
