import type { Box, Emit, Point, PointerAction } from "../protocol";
import { send } from "../cdp";
import { pointerPath } from "../compute/input";
import { LIMITS, M } from "../protocol";

export type PointerTarget = Point & { box?: Box };
export type Pointer = ReturnType<typeof pointer>;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const fill = { r: 59, g: 130, b: 246, a: 0.18 };
const outline = { r: 59, g: 130, b: 246, a: 0.9 };

/**
 * AI pointer (PROTOCOL 2.6 "AI 동작 보이기"): agent.pointer event, a brief Overlay.highlightRect in the Chrome
 * window (no DOM change), and for click/hover a stepped mouseMoved walk from the last point, only while the tab
 * has an open screencast. `watched(tabId)` tells whether a screencast is open for the tab.
 */
export function pointer(emit: Emit, watched: (tabId: number) => boolean) {
  const last = new Map<number, Point>();
  const timers = new Map<number, ReturnType<typeof setTimeout>>();

  function clearTimer(tabId: number) {
    const timer = timers.get(tabId);
    if (timer === undefined) return false;
    clearTimeout(timer);
    timers.delete(tabId);
    return true;
  }

  async function highlight(tabId: number, box: Box) {
    clearTimer(tabId);
    const t = LIMITS.pointerCdpTimeoutMs;
    const rect = {
      x: Math.round(box.x), y: Math.round(box.y),
      width: Math.max(1, Math.round(box.w)), height: Math.max(1, Math.round(box.h)),
      color: fill, outlineColor: outline,
    };
    try { await send(tabId, "Overlay.highlightRect", rect, t); }
    catch {
      // The Overlay domain needs DOM + Overlay enabled on this debugger session.
      try {
        await send(tabId, "DOM.enable", {}, t);
        await send(tabId, "Overlay.enable", {}, t);
        await send(tabId, "Overlay.highlightRect", rect, t);
      } catch { return; }
    }
    clearTimer(tabId);
    timers.set(tabId, setTimeout(() => {
      timers.delete(tabId);
      void send(tabId, "Overlay.hideHighlight", {}, t).catch(() => {});
    }, LIMITS.pointerHighlightMs));
  }

  /**
   * Call right before an AI page action. `walk` is true for click and hover: when someone watches the tab, the
   * mouse moves from the last point in LIMITS.pointerMoveSteps steps over about LIMITS.pointerMoveMs, ending with a
   * pause; the caller then sends the final mouseMoved at the target. Nobody watching → no steps, no pause.
   */
  async function before(tabId: number, action: PointerAction, target: PointerTarget, ref?: string, walk = false) {
    const { x, y, box } = target;
    emit(M.agentPointer, { tabId, x, y, action, ...(ref !== undefined && { ref }), ...(box && { box }) });
    const mark = LIMITS.pointerMarkPx;
    const shown = box ?? (walk ? { x: x - mark / 2, y: y - mark / 2, w: mark, h: mark } : undefined);
    if (shown) void highlight(tabId, shown).catch(() => {});
    const from = last.get(tabId) ?? null;
    last.set(tabId, { x, y });
    if (!walk || !watched(tabId)) return;
    const path = pointerPath(from, { x, y }, LIMITS.pointerMoveSteps);
    if (!path.length) return;
    const pause = LIMITS.pointerMoveMs / LIMITS.pointerMoveSteps;
    for (const point of path) {
      await sleep(pause);
      await send(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", ...point, button: "none", buttons: 0 });
    }
    await sleep(pause);
  }

  /** Before an AI screenshot: drop a highlight still on screen so it is not captured. */
  async function hideForShot(tabId: number) {
    if (clearTimer(tabId)) await send(tabId, "Overlay.hideHighlight", {}, LIMITS.pointerCdpTimeoutMs).catch(() => {});
  }

  function forgetTab(tabId: number) {
    clearTimer(tabId);
    last.delete(tabId);
  }

  function reset() {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    last.clear();
  }

  return { before, hideForShot, forgetTab, reset };
}
