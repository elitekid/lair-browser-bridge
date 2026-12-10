import { describe, it, expect } from "vitest";
import { clickEvents, humanKeyEvent, humanMouseEvent, keyDefinition, modifiersMask, pointerPath, pressEvents } from "../../src/compute/input";

describe("CDP input", () => {
  it("maps named keys, ASCII keys and shifted US punctuation", () => {
    expect(keyDefinition("Enter")).toEqual({ key: "Enter", code: "Enter", keyCode: 13, text: "\r" });
    expect(keyDefinition("Tab")).not.toHaveProperty("text");
    expect(keyDefinition(" ")).toMatchObject({ code: "Space", keyCode: 32, text: " " });
    for (const [key, code, keyCode] of [
      ["a", "KeyA", 65], ["Z", "KeyZ", 90], ["0", "Digit0", 48], ["!", "Digit1", 49],
      ["?", "Slash", 191], [":", "Semicolon", 186], ["|", "Backslash", 220],
      ["ArrowDown", "ArrowDown", 40], ["F12", "F12", 123], ["Meta", "MetaLeft", 91],
    ] as const) expect(keyDefinition(key)).toMatchObject({ code, keyCode });
    expect(keyDefinition("😀")).toEqual({ key: "😀", code: "", keyCode: 0, text: "😀" });
    expect(keyDefinition("constructor")).toEqual({ key: "constructor", code: "", keyCode: 0 });
  });

  it("combines modifier bits and handles absent and repeated names", () => {
    expect(modifiersMask(["Alt", "Control", "Meta", "Shift", "Alt"])).toBe(15);
    expect(modifiersMask(undefined)).toBe(0);
  });

  it("accumulates modifiers on down, applies Shift, and releases in reverse", () => {
    const events = pressEvents("a", ["Alt", "Shift"], false);
    expect(events.map(({ type, key, modifiers }) => [type, key, modifiers])).toEqual([
      ["rawKeyDown", "Alt", 1], ["rawKeyDown", "Shift", 9], ["keyDown", "A", 9],
      ["keyUp", "A", 9], ["keyUp", "Shift", 1], ["keyUp", "Alt", 0],
    ]);
    expect(events[2]).toMatchObject({ text: "A", windowsVirtualKeyCode: 65, code: "KeyA" });
    expect(events[3]).not.toHaveProperty("text");
  });

  it("suppresses shortcut text and includes macOS editing commands only on macOS", () => {
    for (const [key, command] of [
      ["a", "selectAll"], ["c", "copy"], ["v", "paste"], ["x", "cut"], ["z", "undo"],
    ] as const) {
      expect(pressEvents(key, ["Meta"], true)[1]).toMatchObject({ type: "rawKeyDown", commands: [command] });
      expect(pressEvents(key, ["Meta"], false)[1]).not.toHaveProperty("commands");
    }
    expect(pressEvents("z", ["Meta", "Shift"], true)[2]).toMatchObject({ commands: ["redo"] });
    expect(pressEvents("v", ["Control"], true)[1]).not.toHaveProperty("text");
    expect(pressEvents("Tab", undefined, false).map(({ type }) => type)).toEqual(["rawKeyDown", "keyUp"]);
  });

  it("uses supplied code and text for human key events", () => {
    const input = { tabId: 1, key: "a", code: "KeyQ", modifiers: 0 };
    expect(humanKeyEvent({ ...input, kind: "down", text: "a" })).toMatchObject({
      type: "keyDown", key: "a", code: "KeyQ", text: "a", windowsVirtualKeyCode: 65, modifiers: 0,
    });
    expect(humanKeyEvent({ ...input, kind: "down" }).type).toBe("rawKeyDown");
    const up = humanKeyEvent({ ...input, kind: "up", text: "a" });
    expect(up.type).toBe("keyUp");
    expect(up).not.toHaveProperty("text");
  });

  it("maps mouse buttons while pressed and defaults wheel deltas", () => {
    const input = { tabId: 1, x: 2.5, y: 3 };
    expect(humanMouseEvent({ ...input, kind: "down", button: "right", clickCount: 2, modifiers: 4 }))
      .toMatchObject({ type: "mousePressed", x: 2.5, y: 3, button: "right", buttons: 2, clickCount: 2, modifiers: 4 });
    expect(humanMouseEvent({ ...input, kind: "move", button: "middle" })).toMatchObject({ buttons: 4 });
    expect(humanMouseEvent({ ...input, kind: "move" })).toMatchObject({ buttons: 0 });
    expect(humanMouseEvent({ ...input, kind: "up", button: "left" })).toMatchObject({ buttons: 0 });
    expect(humanMouseEvent({ ...input, kind: "wheel", deltaY: -10 }))
      .toMatchObject({ type: "mouseWheel", deltaX: 0, deltaY: -10 });
  });

  it("moves before clicking and increments each press/release pair", () => {
    const events = clickEvents(5, 7, "left", 2);
    expect(events.map(({ type, clickCount, buttons }) => [type, clickCount, buttons])).toEqual([
      ["mouseMoved", undefined, 0], ["mousePressed", 1, 1], ["mouseReleased", 1, 0],
      ["mousePressed", 2, 1], ["mouseReleased", 2, 0],
    ]);
    expect(events.every(({ x, y }) => x === 5 && y === 7)).toBe(true);
    expect(clickEvents(0, 0, "middle", 0).map(({ type }) => type)).toEqual(["mouseMoved"]);
  });

  it("builds the AI pointer path between two points, excluding the target", () => {
    const path = pointerPath({ x: 0, y: 0 }, { x: 80, y: 40 }, 8);
    expect(path).toHaveLength(7);
    expect(path[0]).toEqual({ x: 10, y: 5 });
    expect(path[6]).toEqual({ x: 70, y: 35 });
    expect(pointerPath(null, { x: 1, y: 1 }, 8)).toEqual([]);
    expect(pointerPath({ x: 1, y: 1 }, { x: 1, y: 1 }, 8)).toEqual([]);
    expect(pointerPath({ x: 0, y: 0 }, { x: 9, y: 9 }, 1)).toEqual([]);
    expect(JSON.parse(JSON.stringify(path))).toEqual(path);
  });
});
