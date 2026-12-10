# src/compute

Pure functions only: JSON in, JSON out. No DOM, no `chrome.*`, no timers, no `Date.now()`, no randomness, no global
state (callers pass `now`). Limits and timings come from `src/protocol.ts` (`LIMITS`, `DEFAULTS`); do not copy numbers here.
This folder is the seam where a Pruv-compiled wasm module can replace the TypeScript later, so keep every export's
inputs and outputs plain JSON-serialisable data. When a function's name, arguments or result changes, update this table.

| File | Function | Input | Output |
|---|---|---|---|
| pageRead.ts | `inferRole` | `RawElement` | role string |
| pageRead.ts | `accessibleName` | `RawElement` | name string (≤ `LIMITS.nameMaxChars`) |
| pageRead.ts | `normalizeText` | string | string |
| pageRead.ts | `truncateText` | string, maxChars | `{ text, truncated }` |
| pageRead.ts | `autocompleteHint` | autocomplete attribute string? | lower-case tokens (≤ `LIMITS.nameMaxChars`) or undefined |
| pageRead.ts | `buildPageRead` | `RawPage`, `{ maxChars, includeHidden }`, `PageSignals`, status? | `PageRead` without `documentId` (the handler adds it) |
| signals.ts | `pickHeaders` | headers map or null | picked lower-case headers or null |
| signals.ts | `isCaptchaUrl` | url | boolean |
| signals.ts | `buildSignals` | `RawSignalsDom`, `MainDocNetwork` | `PageSignals` |
| frame.ts | `base64Bytes` | base64 string | decoded byte count |
| frame.ts | `adjustForFrameBytes` | `FrameParams`, bytes, limit? | new `FrameParams` or null |
| frame.ts | `fitScale` | cssWidth, maxWidth | scale ≤ 1 |
| frame.ts | `screenshotPlan` | format, quality, fullPage, maxWidth, maxHeight?, viewport `{x,y,width,height}`, content, deviceScale | `{ params, width, height }` (image in CSS px) |
| flow.ts | `initialFlow` / `flowOnFrame` / `flowOnAck` / `flowOnTick` | `FlowState`, frame or frameId, now, `{ maxUnacked, minIntervalMs }` | `{ state, send }` |
| stall.ts | `stallAction` | `StallInput` | `"none" \| "screenshot" \| "report_stalled"` |
| stall.ts | `stallReason` | window state, tab active | `StallReason` |
| stats.ts | `initialStats` / `statsOnSent` / `statsReport` | `StatsState`, bytes, source, now | state, `{ fps, avgBytes, source }` |
| input.ts | `keyDefinition` | DOM key name | `KeyDef` |
| input.ts | `modifiersMask` | modifier names | bit mask |
| input.ts | `pressEvents` | key, modifiers, isMac | CDP key events |
| input.ts | `humanKeyEvent` | `InputKeyParams` | CDP key event |
| input.ts | `humanMouseEvent` | `InputMouseParams` | CDP mouse event |
| input.ts | `clickEvents` | x, y, button, clickCount | CDP mouse events |
| input.ts | `pointerPath` | from `{x,y}` or null, to `{x,y}`, steps | intermediate points (excludes `to`) |
| misc.ts | `backoffMs` | attempt | delay ms |
| misc.ts | `toTabInfo` | chrome tab fields, attached, lairOwned | `TabInfo` or null |
| misc.ts | `checkParams` | params, spec | error message or null |
| misc.ts | `documentMismatch` | `{ expectOrigin?, expectDocumentId? }`, `{ url, documentId }` | `{ origin, documentId }` or null |
