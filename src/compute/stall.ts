import { LIMITS, type StallReason } from "../protocol";

/**
 * Screencast stall policy (PROTOCOL 2.6): if no screencast frame for LIMITS.stallAfterMs and the tab is alive, fall back to a
 * screenshot every LIMITS.shotIntervalMs (source "screenshot"). If screenshots also fail or time out LIMITS.maxShotFailures times in a row,
 * report stalled once, and keep retrying screenshots at the same interval. A timed-out command still in flight
 * stalls retries and can report immediately. The caller clears shotFailures and stalledReported
 * when a screencast frame or a screenshot succeeds.
 */
export type StallInput = {
  now: number;
  lastScreencastFrameAt: number; // ms; start time of the stream if none yet
  lastShotAt: number | null; // ms of last screenshot attempt, null if none
  shotFailures: number; // consecutive failed/timed-out screenshot attempts
  shotInFlight: boolean;
  shotTimedOut?: boolean;
  stalledReported: boolean;
  tabAlive: boolean;
};

export type StallAction = "none" | "screenshot" | "report_stalled";

export function stallAction(i: StallInput): StallAction {
  if (!i.tabAlive || i.now - i.lastScreencastFrameAt < LIMITS.stallAfterMs) return "none";
  if (!i.stalledReported && ((i.shotInFlight && i.shotTimedOut) || i.shotFailures >= LIMITS.maxShotFailures)) {
    return "report_stalled";
  }
  if (!i.shotInFlight && (i.lastShotAt === null || i.now - i.lastShotAt >= LIMITS.shotIntervalMs)) return "screenshot";
  return "none";
}

/**
 * After stallAction said "screenshot": whether to take it. A page that is visible and already showed Lair a frame is idle,
 * not stalled: Chrome sends no screencast frame while nothing changes, and the last frame still shows the page, so no shot
 * (a shot every second on every idle page was pure load, 2026-12-19). shown = a frame (screencast or screenshot) went to
 * Lair on this stream; visibility = document.visibilityState, null when it could not be read. After a stalled report one
 * shot still goes, so Lair sees the page again.
 */
export function fallbackShot(i: { shown: boolean; visibility: string | null; stalledReported: boolean }): boolean {
  return !i.shown || i.visibility !== "visible" || i.stalledReported;
}

/** minimized window → "minimized"; tab not active in its window → "hidden"; else "unknown". */
export function stallReason(windowState: string | undefined, tabActive: boolean | undefined): StallReason {
  if (windowState === "minimized") return "minimized";
  return tabActive === false ? "hidden" : "unknown";
}
