import type { InputKeyParams, InputMouseParams, ModifierName, Point } from "../protocol";
import { MOD } from "../protocol";

const namedKeys: Readonly<Record<string, readonly [code: string, keyCode: number, text?: string, location?: number]>> = {
  Enter: ["Enter", 13, "\r"],
  Tab: ["Tab", 9],
  Backspace: ["Backspace", 8],
  Delete: ["Delete", 46],
  Escape: ["Escape", 27],
  " ": ["Space", 32, " "],
  ArrowLeft: ["ArrowLeft", 37],
  ArrowUp: ["ArrowUp", 38],
  ArrowRight: ["ArrowRight", 39],
  ArrowDown: ["ArrowDown", 40],
  Home: ["Home", 36],
  End: ["End", 35],
  PageUp: ["PageUp", 33],
  PageDown: ["PageDown", 34],
  Insert: ["Insert", 45],
  Shift: ["ShiftLeft", 16, undefined, 1],
  Control: ["ControlLeft", 17, undefined, 1],
  Alt: ["AltLeft", 18, undefined, 1],
  Meta: ["MetaLeft", 91, undefined, 1],
  CapsLock: ["CapsLock", 20],
};

const punctuation: ReadonlyArray<readonly [keys: string, code: string, keyCode: number]> = [
  [".>", "Period", 190],
  [",<", "Comma", 188],
  ["/?", "Slash", 191],
  [";:", "Semicolon", 186],
  ["'\"", "Quote", 222],
  ["[{", "BracketLeft", 219],
  ["]}", "BracketRight", 221],
  ["\\|", "Backslash", 220],
  ["-_", "Minus", 189],
  ["=+", "Equal", 187],
  ["`~", "Backquote", 192],
];

const macCommands: Readonly<Record<string, string>> = {
  a: "selectAll", c: "copy", v: "paste", x: "cut", z: "undo",
};

const mouseTypes = {
  move: "mouseMoved", down: "mousePressed", up: "mouseReleased", wheel: "mouseWheel",
} as const;

const buttonMasks = { none: 0, left: 1, right: 2, middle: 4 } as const;

/** CDP Input.dispatchKeyEvent params (subset). */
export type CdpKeyEvent = {
  type: "keyDown" | "rawKeyDown" | "keyUp" | "char";
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  nativeVirtualKeyCode?: number;
  text?: string;
  unmodifiedText?: string;
  modifiers?: number;
  location?: number;
  commands?: string[];
};

/** CDP Input.dispatchMouseEvent params (subset). */
export type CdpMouseEvent = {
  type: "mouseMoved" | "mousePressed" | "mouseReleased" | "mouseWheel";
  x: number;
  y: number;
  button?: "none" | "left" | "middle" | "right";
  buttons?: number;
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
  modifiers?: number;
};

export type KeyDef = { key: string; code: string; keyCode: number; text?: string; location?: number };

/**
 * DOM KeyboardEvent.key → definition. Covers Enter, Tab, Backspace, Delete, Escape, Space(" "), Arrow*, Home, End,
 * PageUp, PageDown, Insert, F1-F12, Shift/Control/Alt/Meta, CapsLock, a-z / A-Z, 0-9, common US punctuation.
 * Unknown single characters → { key, code: "", keyCode: 0, text: key }. Unknown names → { key, code: "", keyCode: 0 }.
 */
export function keyDefinition(key: string): KeyDef {
  const named = Object.hasOwn(namedKeys, key) ? namedKeys[key] : undefined;
  if (named) {
    const [code, keyCode, text, location] = named;
    return { key, code, keyCode, ...(text !== undefined && { text }), ...(location !== undefined && { location }) };
  }
  if (/^F(?:[1-9]|1[0-2])$/.test(key)) return { key, code: key, keyCode: 111 + Number(key.slice(1)) };
  if (/^[a-z]$/i.test(key)) {
    const upper = key.toUpperCase();
    return { key, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: key };
  }
  if ([...key].length === 1) {
    const digit = /^[0-9]$/.test(key) ? Number(key) : ")!@#$%^&*(".indexOf(key);
    if (digit >= 0) return { key, code: `Digit${digit}`, keyCode: 48 + digit, text: key };
    const symbol = punctuation.find(([keys]) => keys.includes(key));
    if (symbol) return { key, code: symbol[1], keyCode: symbol[2], text: key };
    return { key, code: "", keyCode: 0, text: key };
  }
  return { key, code: "", keyCode: 0 };
}

export function modifiersMask(mods: ModifierName[] | undefined): number {
  return (mods ?? []).reduce((mask, mod) => mask | MOD[mod], 0);
}

/**
 * Events for page.press: modifier keyDowns, the key's keyDown (type "keyDown" with text when it produces text and
 * no Control/Meta is held, otherwise "rawKeyDown"), keyUp, then modifier keyUps in reverse. Shift + a letter yields upper-case text.
 * On macOS (isMac) Meta+a/c/v/x/z add commands ["selectAll"|"copy"|"paste"|"cut"|"undo"] (Meta+Shift+z → "redo") so editing shortcuts work.
 */
export function pressEvents(key: string, mods: ModifierName[] | undefined, isMac: boolean): CdpKeyEvent[] {
  const events: CdpKeyEvent[] = [];
  const held = [...new Set(mods)];
  let mask = 0;
  for (const mod of held) {
    mask |= MOD[mod];
    events.push({ ...keyFields(keyDefinition(mod)), type: "rawKeyDown", modifiers: mask });
  }

  const effectiveKey = (mask & MOD.Shift) && /^[a-z]$/i.test(key) ? key.toUpperCase() : key;
  const definition = keyDefinition(effectiveKey);
  const fields = keyFields(definition);
  const text = (mask & (MOD.Control | MOD.Meta)) ? undefined : definition.text;
  const shortcut = key.toLowerCase();
  const command = !isMac || !(mask & MOD.Meta) ? undefined
    : shortcut === "z" && (mask & MOD.Shift) ? "redo"
    : Object.hasOwn(macCommands, shortcut) ? macCommands[shortcut] : undefined;
  events.push({
    ...fields,
    type: text !== undefined ? "keyDown" : "rawKeyDown",
    modifiers: mask,
    ...(text !== undefined && { text }),
    ...(command && { commands: [command] }),
  });
  events.push({ ...fields, type: "keyUp", modifiers: mask });

  for (const mod of held.reverse()) {
    mask &= ~MOD[mod];
    events.push({ ...keyFields(keyDefinition(mod)), type: "keyUp", modifiers: mask });
  }
  return events;
}

/** input.key → one CDP event. down → "keyDown" if text, else "rawKeyDown"; up → "keyUp". keyCode from keyDefinition(key). */
export function humanKeyEvent(p: InputKeyParams): CdpKeyEvent {
  const text = p.kind === "down" ? p.text : undefined;
  return {
    ...keyFields(keyDefinition(p.key)),
    code: p.code,
    type: p.kind === "up" ? "keyUp" : text ? "keyDown" : "rawKeyDown",
    ...(text && { text }),
    ...(p.modifiers !== undefined && { modifiers: p.modifiers }),
  };
}

/** input.mouse → one CDP event. buttons bitmask: left=1, right=2, middle=4 (set while pressed: for down and move with a button). wheel → mouseWheel with deltaX/deltaY (default 0). */
export function humanMouseEvent(p: InputMouseParams): CdpMouseEvent {
  const { kind, x, y, button, clickCount, modifiers } = p;
  return {
    type: mouseTypes[kind],
    x,
    y,
    ...(button !== undefined && { button }),
    buttons: kind === "down" || kind === "move" ? buttonMasks[button ?? "none"] : 0,
    ...(clickCount !== undefined && { clickCount }),
    ...(modifiers !== undefined && { modifiers }),
    ...(kind === "wheel" && { deltaX: p.deltaX ?? 0, deltaY: p.deltaY ?? 0 }),
  };
}

/**
 * AI pointer path (PROTOCOL 2.6): the points strictly between `from` and `to` at i/steps, i = 1..steps-1.
 * The caller sends these as mouseMoved, then the move to `to` itself. No previous point or steps <= 1 → [].
 */
export function pointerPath(from: Point | null, to: Point, steps: number): Point[] {
  if (!from || steps <= 1 || (from.x === to.x && from.y === to.y)) return [];
  const points: Point[] = [];
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    points.push({ x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t });
  }
  return points;
}

/** page.click → mouseMoved, then clickCount × (mousePressed, mouseReleased) with clickCount 1..n. */
export function clickEvents(x: number, y: number, button: "left" | "right" | "middle", clickCount: number): CdpMouseEvent[] {
  const events: CdpMouseEvent[] = [{ type: "mouseMoved", x, y, button: "none", buttons: 0 }];
  for (let count = 1; count <= clickCount; count++) {
    events.push(
      { type: "mousePressed", x, y, button, buttons: buttonMasks[button], clickCount: count },
      { type: "mouseReleased", x, y, button, buttons: 0, clickCount: count },
    );
  }
  return events;
}

function keyFields({ key, code, keyCode, location }: KeyDef): Omit<CdpKeyEvent, "type"> {
  return {
    key,
    code,
    windowsVirtualKeyCode: keyCode,
    ...(location !== undefined && { location }),
  };
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

function timeValue(text: string): string | null {
  const m = /^(?:(오전|오후)\s*)?(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?\s*(?:([ap])\.?\s?m\.?|(오전|오후))?$/i.exec(text);
  if (!m) return null;
  if (m[1] && m[7]) return null;
  let hour = Number(m[2]);
  const minute = Number(m[3]), second = m[4] === undefined ? undefined : Number(m[4]);
  const korean = m[1] ?? m[7];
  const half = m[6] ? m[6].toLowerCase() : korean ? (korean === "오후" ? "p" : "a") : undefined;
  if (half) {
    if (hour < 1 || hour > 12) return null;
    hour = hour % 12 + (half === "p" ? 12 : 0);
  }
  if (hour > 23 || minute > 59 || (second !== undefined && second > 59)) return null;
  let out = pad(hour) + ":" + pad(minute);
  if (second !== undefined) out += ":" + pad(second);
  if (m[5] !== undefined) out += "." + m[5].padEnd(3, "0");
  return out;
}

function dateValue(text: string): string | null {
  const m = /^(\d{4})[-/.]\s?(\d{1,2})[-/.]\s?(\d{1,2})\.?$/.exec(text);
  return m ? m[1] + "-" + pad(Number(m[2])) + "-" + pad(Number(m[3])) : null;
}

/** Input types fieldValue sets as a value (not null). page.type does not clear them first: the value set replaces the old one. */
export const valueInputTypes = ["time", "date", "datetime-local", "month", "week", "color", "range"];

/**
 * page.type on an input whose value is not typed letter by letter (PROTOCOL 2.5): the value to set for `type`, or
 * null when `type` takes typed text (Input.insertText). Common spellings become the HTML value form
 * ("2:30 PM" → "14:30", "2026/1/5" → "2026-01-05", "#ABC" → "#aabbcc"); anything else is passed on trimmed, and the
 * browser's own value rules decide (an invalid value becomes "", which the caller reads back as a failure).
 */
export function fieldValue(type: string, text: string): string | null {
  const t = text.trim();
  switch (type) {
    case "time": return timeValue(t) ?? t;
    case "date": return dateValue(t) ?? t;
    case "datetime-local": {
      const m = /^(\S+?)(?:T|\s+)(.+)$/.exec(t);
      const date = m && dateValue(m[1]), time = m && timeValue(m[2].trim());
      return date && time ? date + "T" + time : t;
    }
    case "month": {
      const m = /^(\d{4})[-/.]\s?(\d{1,2})\.?$/.exec(t);
      return m ? m[1] + "-" + pad(Number(m[2])) : t;
    }
    case "week": {
      const m = /^(\d{4})-?\s?w(\d{1,2})$/i.exec(t);
      return m ? m[1] + "-W" + pad(Number(m[2])) : t;
    }
    case "color": {
      const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(t);
      if (!m) return t;
      const hex = m[1].toLowerCase();
      return "#" + (hex.length === 3 ? hex.replace(/./g, c => c + c) : hex);
    }
    case "range": return t;
    default: return null;
  }
}
