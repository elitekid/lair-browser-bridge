import { describe, it, expect } from "vitest";
import { flowOnAck, flowOnFrame, flowOnTick, initialFlow } from "../../src/compute/flow";

const options = { maxUnacked: 2, minIntervalMs: 20 };
const frame = (frameId: number) => ({ frameId, bytes: 100 });

describe("frame flow", () => {
  it("starts with no frames and permits immediate sending", () => {
    const initial = initialFlow();
    expect(initial).toEqual({ unacked: [], pending: null, lastSentAt: null });
    expect(JSON.parse(JSON.stringify(initial))).toEqual(initial);
    expect(flowOnTick(initial, 0, options)).toEqual({ state: initial, send: null });
    expect(flowOnFrame(initial, frame(1), 0, options)).toEqual({
      state: { unacked: [1], pending: null, lastSentAt: 0 }, send: frame(1),
    });
    expect(initial.unacked).toEqual([]);
  });

  it("keeps only the newest pending frame and releases it when an ACK opens capacity", () => {
    const first = flowOnFrame(initialFlow(), frame(1), 0, options);
    const second = flowOnFrame(first.state, frame(2), 20, options);
    const third = flowOnFrame(second.state, frame(3), 40, options);
    const fourth = flowOnFrame(third.state, frame(4), 41, options);
    expect(fourth.send).toBeNull();
    expect(fourth.state.pending).toEqual(frame(4));
    expect(flowOnAck(fourth.state, 999, 50, options)).toEqual({ state: fourth.state, send: null });
    expect(flowOnAck(fourth.state, 1, 50, options)).toEqual({
      state: { unacked: [2, 4], pending: null, lastSentAt: 50 }, send: frame(4),
    });
  });

  it("waits for the exact throttle boundary even after an ACK", () => {
    const first = flowOnFrame(initialFlow(), frame(1), 0, options);
    const waiting = flowOnFrame(first.state, frame(2), 5, options);
    const ack = flowOnAck(waiting.state, 1, 10, options);
    expect(ack.send).toBeNull();
    expect(ack.state.unacked).toEqual([]);
    expect(flowOnTick(ack.state, 19, options).send).toBeNull();
    expect(flowOnTick(ack.state, 20, options).send).toEqual(frame(2));
    expect(flowOnFrame(ack.state, frame(3), 20, options).state.pending).toBeNull();
  });
});
