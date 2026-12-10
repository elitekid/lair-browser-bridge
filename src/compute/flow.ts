/**
 * Screencast flow control toward Lair (PROTOCOL 2.6).
 * At most `maxUnacked` (2) frames may be un-acked by Lair. Extra frames are dropped except the newest, which is
 * held in `pending` and sent on the next ack. `minIntervalMs` (= 1000 / maxFps) throttles sending: a frame arriving
 * too soon is held as pending and released by onTick once the interval has passed.
 */

export type FlowFrame = { frameId: number; bytes: number };

export type FlowState = {
  unacked: number[]; // frameIds sent to Lair and not acked yet
  pending: FlowFrame | null; // newest frame held back
  lastSentAt: number | null; // ms, null until the first send
};

export type FlowOptions = { maxUnacked: number; minIntervalMs: number };

export function initialFlow(): FlowState {
  return { unacked: [], pending: null, lastSentAt: null };
}

/** A new frame arrived. Returns the new state and the frame to send now (or null). */
export function flowOnFrame(s: FlowState, f: FlowFrame, now: number, o: FlowOptions): { state: FlowState; send: FlowFrame | null } {
  return flowOnTick({ ...s, pending: f }, now, o);
}

/** Lair acked frameId (unknown ids are ignored). May release pending. */
export function flowOnAck(s: FlowState, frameId: number, now: number, o: FlowOptions): { state: FlowState; send: FlowFrame | null } {
  const unacked = s.unacked.includes(frameId) ? s.unacked.filter((id) => id !== frameId) : s.unacked;
  return flowOnTick(unacked === s.unacked ? s : { ...s, unacked }, now, o);
}

/** Periodic tick (callers run it every ~50 ms while pending != null). May release pending. */
export function flowOnTick(s: FlowState, now: number, o: FlowOptions): { state: FlowState; send: FlowFrame | null } {
  if (!s.pending || s.unacked.length >= o.maxUnacked || (s.lastSentAt !== null && now - s.lastSentAt < o.minIntervalMs)) {
    return { state: s, send: null };
  }
  return {
    state: { unacked: [...s.unacked, s.pending.frameId], pending: null, lastSentAt: now },
    send: s.pending,
  };
}
