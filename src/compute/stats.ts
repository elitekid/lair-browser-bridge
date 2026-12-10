import type { FrameSource } from "../protocol";

/** Rolling stats for `screencast.status` (every 5 s). */
export type StatsState = { windowStart: number; frames: number; bytes: number; lastSource: FrameSource };

export function initialStats(now: number): StatsState {
  return { windowStart: now, frames: 0, bytes: 0, lastSource: "screencast" };
}

export function statsOnSent(s: StatsState, bytes: number, source: FrameSource): StatsState {
  return { ...s, frames: s.frames + 1, bytes: s.bytes + bytes, lastSource: source };
}

/** fps = frames / elapsed seconds (1 decimal), avgBytes = rounded mean (0 when no frames). Resets the window to now. */
export function statsReport(s: StatsState, now: number): { report: { fps: number; avgBytes: number; source: FrameSource }; state: StatsState } {
  const elapsedMs = now - s.windowStart;
  return {
    report: {
      fps: elapsedMs > 0 ? Math.round(s.frames * 10_000 / elapsedMs) / 10 : 0,
      avgBytes: s.frames > 0 ? Math.round(s.bytes / s.frames) : 0,
      source: s.lastSource,
    },
    state: { ...initialStats(now), lastSource: s.lastSource },
  };
}
