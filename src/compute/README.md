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
| pageRead.ts | `fieldExpectation` | `{ type?, autocomplete? }` or undefined | normalised `{ type?, autocomplete? }` ("" = absent) or null |
| pageRead.ts | `buildPageRead` | `RawPage`, `{ maxChars, includeHidden }`, `PageSignals`, status? | `PageRead` without `documentId` (the handler adds it) |
| signals.ts | `pickHeaders` | headers map or null | picked lower-case headers or null |
| signals.ts | `isCaptchaUrl` | url | boolean |
| signals.ts | `buildSignals` | `RawSignalsDom`, `MainDocNetwork` | `PageSignals` |
| frame.ts | `base64Bytes` | base64 string | decoded byte count |
| frame.ts | `adjustForFrameBytes` | `FrameParams`, bytes, limit? | new `FrameParams` or null |
| frame.ts | `fitScale` | cssWidth, maxWidth | scale ≤ 1 |
| frame.ts | `screenshotParams` | format, quality | `Page.captureScreenshot` params without a clip |
| frame.ts | `fullPagePlan` | content `{width,height}` (CSS px), deviceScale, zoom, maxWidth, tileMaxPx?, maxSide?, maxPixels? | `{ width, height, tiles: [{ clip {x,y,width,height,scale:1} (DIP), dest {x,y,width,height} (output px) }] }` |
| frame.ts | `shotResize` | `{ width, height, deviceScale, maxWidth, maxHeight? }` (decoded image in device px) | `{ width, height, resize }` (CSS px within the limits; resize false = keep the bytes) |
| frame.ts | `zoomedMeta` | screencast frame meta (DIP sizes), browser zoom factor | meta with deviceWidth/Height and offsetTop in CSS px (same object when zoom is 1) |
| flow.ts | `initialFlow` / `flowOnFrame` / `flowOnAck` / `flowOnTick` | `FlowState`, frame or frameId, now, `{ maxUnacked, minIntervalMs }` | `{ state, send }` |
| stall.ts | `stallAction` | `StallInput` | `"none" \| "screenshot" \| "report_stalled"` |
| stall.ts | `fallbackShot` | `{ shown, visibility (string or null), stalledReported }` | boolean (take the fallback screenshot) |
| stall.ts | `stallReason` | window state, tab active | `StallReason` |
| stats.ts | `initialStats` / `statsOnSent` / `statsReport` | `StatsState`, bytes, source, now | state, `{ fps, avgBytes, source }` |
| input.ts | `keyDefinition` | DOM key name | `KeyDef` |
| input.ts | `modifiersMask` | modifier names | bit mask |
| input.ts | `pressEvents` | key, modifiers, isMac | CDP key events |
| input.ts | `humanKeyEvent` | `InputKeyParams` | CDP key event |
| input.ts | `humanMouseEvent` | `InputMouseParams` | CDP mouse event |
| input.ts | `clickEvents` | x, y, button, clickCount | CDP mouse events |
| input.ts | `fieldValue` | input type, text | value to set (HTML value form) or null (type the text) |
| input.ts | `valueInputTypes` (constant) | - | input types `fieldValue` sets as a value; `page.type` does not clear them first |
| input.ts | `pointerPath` | from `{x,y}` or null, to `{x,y}`, steps | intermediate points (excludes `to`) |
| browser.ts | `identifyBrowser` | `BrowserSignals` (brands, fullVersionList?, userAgent, braveApi, vivaldiWindow) | `{ name, version, engineVersion }` (PROTOCOL 2.3) |
| misc.ts | `backoffMs` | attempt | delay ms |
| misc.ts | `tabUrl` | `{ url?, pendingUrl? }` | url, else pendingUrl, else "" |
| misc.ts | `toTabInfo` | chrome tab fields, attached, lairOwned, opener? (parent tabId) | `TabInfo` or null |
| misc.ts | `checkParams` | params, spec | error message or null |
| misc.ts | `documentMismatch` | `{ expectOrigin?, expectDocumentId? }`, `{ url, documentId }` | `{ origin, documentId }` or null |
| misc.ts | `inheritsOpener` | new tab url (pendingUrl or url, "" when unknown) | boolean (PROTOCOL 2.4) |
| misc.ts | `pickWindowOpen` | `{ url, at }[]` (oldest first), tab url, anyAddress, tab created time, other waiting tabs' created times | index of the `Page.windowOpen` the tab takes, or -1 (PROTOCOL 2.4) |
| share.ts | `cleanUrl` | url | url without user name and password |
| share.ts | `sniffImage` | first bytes (number[]) | `"image/png" \| "image/jpeg" \| "image/gif" \| "image/webp"` or null |
| share.ts | `imagePlan` | width, height, source type or null, maxSide? | `{ width, height, encode: "image/png" \| "image/jpeg" \| null }` (PROTOCOL 2.9) |
| share.ts | `tidyMarkdown` | raw markdown, maxChars? | `{ markdown, truncated }` |
| share.ts | `oneLine` | text, maxChars | one line of text |
| run.ts | `runSnapshot` | sessionId, owned ids, attached ids, Lair window id?, live `{ tabId, targetId }[]`, assigned ids? | `RunSnapshot` to keep in local storage |
| run.ts | `restoreRun` | saved snapshot (any shape), live `{ tabId, targetId }[]` | `{ sessionId, owned, attached, assigned, lairWindowId? }` or null (new browser run) |
