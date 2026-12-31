import type { Emit, Handlers } from "../protocol";
import { ensureAttached, onEvent, send } from "../cdp";
import { adjustForFrameBytes, base64Bytes, screenshotParams, zoomedMeta } from "../compute/frame";
import { flowOnAck, flowOnFrame, flowOnTick, initialFlow } from "../compute/flow";
import { fallbackShot, stallAction, stallReason } from "../compute/stall";
import { viewportShot } from "./image";
import { initialStats, statsOnSent, statsReport } from "../compute/stats";
import { BridgeError, DEFAULTS, E, LIMITS, M, type FrameSource, type ScreencastMeta } from "../protocol";

type Packet = { data: string; meta: ScreencastMeta; source: FrameSource };
type Start = { tabId: number; maxWidth?: number; maxHeight?: number; quality?: number; everyNthFrame?: number; maxFps?: number };

function newStream(streamId: string, p: Start) {
  const now = Date.now();
  return {
    streamId, tabId: p.tabId, frameId: 0, flow: initialFlow(), stats: initialStats(now),
    options: { maxUnacked: LIMITS.ackWindow, minIntervalMs: 1000 / (p.maxFps ?? DEFAULTS.screencast.maxFps) },
    params: {
      maxWidth: p.maxWidth ?? DEFAULTS.screencast.maxWidth,
      maxHeight: p.maxHeight ?? DEFAULTS.screencast.maxHeight,
      quality: p.quality ?? DEFAULTS.screencast.quality,
    },
    everyNthFrame: p.everyNthFrame ?? DEFAULTS.screencast.everyNthFrame,
    lastScreencastFrameAt: now, lastShotAt: null as number | null,
    /** streamId already returned to Lair: only then may screencast.ended name it (PROTOCOL 2.6). */
    issued: false,
    /** A frame (screencast or screenshot) went into this stream and none was dropped since: Lair has the current picture. */
    shown: false,
    /** Browser zoom of the tab (chrome.tabs.getZoom, kept by onZoomChange); frame meta is divided by it. */
    zoom: 1, zoomChanged: false,
    shotFailures: 0, shotInFlight: false, shotTimedOut: false, stalledReported: false, recoveryGeneration: 0,
    packets: new Map<number, Packet>(), timer: undefined as ReturnType<typeof setInterval> | undefined,
  };
}
type Stream = ReturnType<typeof newStream>;
type StreamQueue = { tail: Promise<unknown>; generation: number };
/** PROTOCOL 2.6 screencast.ended reason (a stream ended by something other than screencast.stop). */
export type EndReason = "replaced" | "tab_closed" | "detached";

export function screencast(emit: Emit) {
  const streams = new Map<string, Stream>();
  const byTab = new Map<number, Stream>();
  const queues = new Map<number, StreamQueue>();
  /** Tabs being shot full-page (count of shots running): their frames do not go to Lair. */
  const held = new Map<number, number>();
  let counter = 0;
  let generation = 0;
  let unsubscribeFrames: (() => void) | undefined;
  function queue<T>(id: number, job: (current: () => boolean) => Promise<T>) {
    const state: StreamQueue = queues.get(id) ?? { tail: Promise.resolve(), generation: 0 };
    const globalGeneration = generation;
    const tabGeneration = state.generation;
    const current = () => generation === globalGeneration && state.generation === tabGeneration;
    const result = state.tail.then(() => job(current));
    const tail = result.catch(() => {});
    state.tail = tail;
    queues.set(id, state);
    void tail.then(() => { if (state.tail === tail) queues.delete(id); });
    return result;
  }
  function removeStream(s: Stream) {
    clearInterval(s.timer);
    streams.delete(s.streamId);
    byTab.delete(s.tabId);
    s.packets.clear();
    if (!streams.size) {
      unsubscribeFrames?.();
      unsubscribeFrames = undefined;
      chrome.tabs.onZoomChange.removeListener(onZoom);
    }
  }
  function forgetTab(id: number, reason?: EndReason) {
    const state = queues.get(id);
    if (state) state.generation++;
    const s = byTab.get(id);
    if (s) {
      removeStream(s);
      if (reason && s.issued) emit(M.screencastEnded, { streamId: s.streamId, tabId: s.tabId, reason });
    }
  }
  function stopCDP(s: Stream) {
    return send(s.tabId, "Page.stopScreencast").catch(() => {});
  }
  function stop(s: Stream) {
    forgetTab(s.tabId);
    return queue(s.tabId, () => stopCDP(s));
  }
  function startCDP(s: Stream) {
    return send(s.tabId, "Page.startScreencast", { format: "jpeg", ...s.params, everyNthFrame: s.everyNthFrame });
  }
  function apply(s: Stream, change: ReturnType<typeof flowOnFrame>) {
    s.flow = change.state;
    const frame = change.send;
    if (frame) {
      const packet = s.packets.get(frame.frameId)!;
      emit(M.screencastFrame, { streamId: s.streamId, tabId: s.tabId, frameId: frame.frameId, format: "jpeg", ...packet });
      s.stats = statsOnSent(s.stats, frame.bytes, packet.source);
      const next = adjustForFrameBytes(s.params, frame.bytes);
      if (next) {
        s.params = next;
        void queue(s.tabId, async () => {
          if (!streams.has(s.streamId) || s.params !== next) return;
          await send(s.tabId, "Page.stopScreencast");
          if (streams.has(s.streamId)) await startCDP(s);
        }).catch(console.warn);
      }
    }
    for (const id of s.packets.keys()) if (id !== s.flow.pending?.frameId) s.packets.delete(id);
  }
  function receive(s: Stream, packet: Packet) {
    // PROTOCOL 2.6: while a full-page shot runs, Chrome draws the whole page as a thin strip.
    // What Lair shows may now be out of date: without a newer frame the stall fallback shoots the page once.
    if (held.has(s.tabId)) { s.shown = false; return; }
    const frameId = ++s.frameId;
    s.shown = true;
    s.packets.set(frameId, packet);
    apply(s, flowOnFrame(s.flow, { frameId, bytes: base64Bytes(packet.data) }, Date.now(), s.options));
  }
  function recover(s: Stream) {
    s.shotFailures = 0;
    s.shotTimedOut = false;
    s.stalledReported = false;
    s.recoveryGeneration++;
  }
  const onFrame: Parameters<typeof onEvent>[0] = (id, method, p) => {
    if (method !== "Page.screencastFrame") return;
    const s = byTab.get(id);
    if (!s) return;
    void send(id, "Page.screencastFrameAck", { sessionId: p.sessionId }).catch(console.warn);
    s.lastScreencastFrameAt = Date.now();
    recover(s);
    const { deviceWidth, deviceHeight, offsetTop, pageScaleFactor, scrollOffsetX, scrollOffsetY, timestamp } = p.metadata;
    receive(s, { source: "screencast", data: p.data,
      meta: zoomedMeta({ deviceWidth, deviceHeight, offsetTop, pageScaleFactor, scrollOffsetX, scrollOffsetY, timestamp }, s.zoom) });
  };
  const onZoom = ({ tabId, newZoomFactor }: chrome.tabs.OnZoomChangeInfo) => {
    const s = byTab.get(tabId);
    if (!s || !(newZoomFactor > 0)) return;
    const changed = newZoomFactor !== s.zoom;
    s.zoom = newZoomFactor;
    s.zoomChanged = true;
    // Vivaldi can stop sending screencast frames after a zoom change while the page keeps drawing (seen once on
    // Windows); the page still answers, so the stall fallback reads it as idle. Starting the screencast again is
    // what picking the tab again in Lair did. Zoom changes are rare, so this costs nothing on the frame path.
    if (changed && s.issued) {
      void queue(tabId, async () => {
        if (byTab.get(tabId) !== s) return;
        await send(tabId, "Page.stopScreencast");
        if (byTab.get(tabId) === s) await startCDP(s);
      }).catch(console.warn);
    }
  };
  /** document.visibilityState, or null when a dialog blocks reading it (a stuck page times out instead). */
  async function pageVisibility(tabId: number, trackCompletion: (command: Promise<unknown>) => void): Promise<string | null> {
    try {
      const { result } = await send(tabId, "Runtime.evaluate", { expression: "document.visibilityState", returnByValue: true },
        LIMITS.shotTimeoutMs, trackCompletion);
      return typeof result?.value === "string" ? result.value : null;
    } catch (error) {
      if (error instanceof BridgeError && error.code === E.dialogOpen) return null;
      throw error;
    }
  }
  async function tick(s: Stream) {
    const now = Date.now();
    apply(s, flowOnTick(s.flow, now, s.options));
    if (now - s.stats.windowStart >= LIMITS.statusIntervalMs) {
      const { state, report } = statsReport(s.stats, now);
      s.stats = state;
      emit(M.screencastStatus, { streamId: s.streamId, ...report });
    }
    const action = stallAction({
      now, tabAlive: streams.has(s.streamId), lastScreencastFrameAt: s.lastScreencastFrameAt,
      lastShotAt: s.lastShotAt, shotFailures: s.shotFailures, shotInFlight: s.shotInFlight,
      shotTimedOut: s.shotTimedOut, stalledReported: s.stalledReported,
    });
    if (action === "none" || held.has(s.tabId)) return;
    const recoveryGeneration = s.recoveryGeneration;
    const stillStalled = () => streams.has(s.streamId) && recoveryGeneration === s.recoveryGeneration;
    if (action === "report_stalled") {
      s.stalledReported = true;
      const tab = await chrome.tabs.get(s.tabId).catch(() => undefined);
      if (!tab || !stillStalled()) return;
      const win = await chrome.windows.get(tab.windowId).catch(() => undefined);
      if (stillStalled()) emit(M.screencastStalled, { streamId: s.streamId, reason: stallReason(win?.state, tab.active) });
    } else {
      s.lastShotAt = now;
      s.shotInFlight = true;
      let completion: Promise<unknown> | undefined;
      const trackCompletion = (command: Promise<unknown>) => { completion = command; };
      try {
        const probe = s.shown && !s.stalledReported;
        const visibility = probe ? await pageVisibility(s.tabId, trackCompletion) : null;
        if (!stillStalled()) return;
        if (!fallbackShot({ shown: s.shown, visibility, stalledReported: s.stalledReported })) {
          s.shotFailures = 0; // the page answered: idle, not stalled
          return;
        }
        const { cssVisualViewport: v, visualViewport: device } = await send(s.tabId, "Page.getLayoutMetrics", {}, LIMITS.shotTimeoutMs, trackCompletion);
        if (!stillStalled()) return;
        const deviceScale = device.clientWidth / v.clientWidth;
        const params = screenshotParams("jpeg", s.params.quality);
        const shot = await viewportShot(s.tabId, { params, format: "jpeg", deviceScale, ...s.params }, LIMITS.shotTimeoutMs, trackCompletion);
        if (!stillStalled()) return;
        recover(s);
        const pageScaleFactor = v.scale ?? 1;
        // The image is the whole view (scroll bars included) scaled to CSS px; meta is in zoom-adjusted CSS px like a
        // screencast frame's, so Lair maps pointer positions the same way for both.
        receive(s, { source: "screenshot", data: shot.data, meta: { deviceWidth: shot.cssWidth * pageScaleFactor,
          deviceHeight: shot.cssHeight * pageScaleFactor,
          pageScaleFactor, offsetTop: 0, scrollOffsetX: v.pageX, scrollOffsetY: v.pageY } });
      } catch (error) {
        if (stillStalled()) {
          s.shotFailures++;
          s.shotTimedOut = error instanceof BridgeError && error.code === E.timeout;
        }
      } finally {
        await completion?.catch(() => {});
        s.shotInFlight = false;
        s.shotTimedOut = false;
      }
    }
  }
  const methods: Handlers["methods"] = {
    [M.screencastStart]: (p: Start, expired?: () => boolean) => queue(p.tabId, async current => {
      const checkCurrent = () => {
        if (!current()) throw new BridgeError(E.notAttached, "Screencast start canceled");
        // Lair already got `timeout` and never learns this streamId: do not leave a stream running for it.
        if (expired?.()) throw new BridgeError(E.timeout, "Screencast start timed out");
      };
      checkCurrent();
      await ensureAttached(p.tabId, () => !current());
      checkCurrent();
      const previous = byTab.get(p.tabId);
      if (previous) {
        removeStream(previous);
        if (previous.issued) emit(M.screencastEnded, { streamId: previous.streamId, tabId: previous.tabId, reason: "replaced" });
        await stopCDP(previous);
        checkCurrent();
      }
      const s = newStream("s" + ++counter, p);
      byTab.set(p.tabId, s);
      streams.set(s.streamId, s);
      if (!unsubscribeFrames) {
        unsubscribeFrames = onEvent(onFrame);
        chrome.tabs.onZoomChange.addListener(onZoom);
      }
      try {
        const zoom = await chrome.tabs.getZoom(p.tabId).catch(() => 1);
        if (!s.zoomChanged && zoom > 0) s.zoom = zoom; // a change that arrived meanwhile wins
        await startCDP(s);
        checkCurrent();
        s.timer = setInterval(() => { void tick(s).catch(console.warn); }, LIMITS.streamTickMs);
        s.issued = true;
        return { streamId: s.streamId };
      } catch (error) {
        if (streams.has(s.streamId)) {
          removeStream(s);
          await stopCDP(s);
        }
        throw error;
      }
    }),
    [M.screencastStop]: async ({ streamId }) => {
      const s = streams.get(streamId);
      if (s) await stop(s);
      return {};
    },
  };
  const events: Handlers["events"] = {
    [M.screencastAck]: ({ streamId, frameId }) => {
      const s = streams.get(streamId);
      if (s) apply(s, flowOnAck(s.flow, frameId, Date.now(), s.options));
    },
  };
  /** Link to Lair lost: nobody is watching, so stop every stream (timers and CDP screencast). */
  function stopAll() {
    generation++;
    for (const s of streams.values()) void stop(s).catch(console.warn);
  }
  /** No frame of this tab goes to Lair from now until shortly after the returned function is called (PROTOCOL 2.6). */
  function holdFrames(tabId: number) {
    held.set(tabId, (held.get(tabId) ?? 0) + 1);
    const current = byTab.get(tabId);
    if (current) recover(current); // a screenshot fallback already under way is dropped too
    const release = () => {
      const left = (held.get(tabId) ?? 1) - 1;
      if (left) held.set(tabId, left);
      else held.delete(tabId);
      const s = byTab.get(tabId);
      if (s) s.lastScreencastFrameAt = Date.now(); // the stall clock starts again after the shot
    };
    return () => { setTimeout(release, LIMITS.shotSettleMs); };
  }
  /** A screencast is open for this tab (someone is watching it in Lair). */
  const watching = (tabId: number) => byTab.has(tabId);
  /** The streamId Lair got for this tab's current screencast (PROTOCOL 2.6 input.failed). */
  const streamOf = (tabId: number) => { const s = byTab.get(tabId); return s?.issued ? s.streamId : undefined; };
  return { methods, events, forgetTab, stopAll, watching, streamOf, holdFrames };
}
