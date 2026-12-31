# Lair Browser Bridge

Chrome (MV3) extension that connects your browser to the [Lair](https://lair.one/) desktop app,
so Lair's AI tools can read, screenshot and operate real browser tabs, and you can watch and drive them inside Lair.

- Transport: Chrome Native Messaging (host `com.lair.browser_bridge`, registered by the Lair app; only this extension's ID is allowed).
- Tab control: `chrome.debugger` (Chrome DevTools Protocol).
- Protocol: [docs/PROTOCOL.md](docs/PROTOCOL.md) (the contract between this extension and Lair)
- Browsers: Chrome, Edge, Brave, Naver Whale, Vivaldi, Chromium on macOS, Windows and Linux (Chrome 116+).

Status: 0.1.2 (protocol v1), submitted to the Chrome Web Store on 2026-12-31; it offers 0.1.1 until 0.1.2 is approved. On Edge Add-ons 0.1.1 is in review (submitted 2026-12-25) and Edge offers 0.1.0 until it is approved; 0.1.2 is submitted there after that.

## Install

- Chrome Web Store (also for Brave, Naver Whale, Vivaldi and Chromium): https://chromewebstore.google.com/detail/kcchknnonmbecahnfaagciofpcgfljkh
- Microsoft Edge Add-ons: https://microsoftedge.microsoft.com/addons/detail/kfmkbmkhaoepedjfbgoedaeohipnkmfn
- Then install and start [Lair](https://lair.one/#install). The extension connects by itself.

## Install (development build)

```sh
npm install
npm run build          # → dist/
```

Then open `chrome://extensions` (or `edge://extensions`, `brave://extensions`, `whale://extensions`, `vivaldi://extensions`), turn on **Developer mode**,
click **Load unpacked** and pick the `dist/` folder. Start Lair; the extension connects by itself — there is no
pairing step. The toolbar popup shows the connection state and the tabs Lair is holding.

Development extension ID (fixed by the public `key` in `static/manifest.json`): `jkpjkanbkakbokpgcodgcnpjcebhiaen`
(`npm run extension-id` prints it). The Chrome Web Store build gets its own ID; Lair allows both.

## How it works

```
[extension service worker] --connectNative--> [native host (started by the browser)] --local socket--> [Lair app]
```

- The extension talks only to the native host `com.lair.browser_bridge`. It has no `externally_connectable`,
  no content scripts and no host permissions, so web pages and other extensions cannot talk to it.
- The browser only starts the host for extension IDs listed in the host manifest's `allowed_origins`, and the
  host authenticates to Lair with a per-launch secret readable only by your OS user.
- Tabs are driven with `chrome.debugger`. While attached, the browser shows its "is debugging this browser"
  bar; that bar cannot be hidden. Pressing **Cancel** on it detaches and Lair is told (`tab.detached`).
- AI-opened tabs go to a separate "Lair" window and tab group, so your own active tab is not taken over.

### Security notes

This extension deliberately has no approval prompts: once installed and Lair is running, Lair can open, read,
screenshot, click, type into and run JavaScript in any tab, including tabs you are signed in to. Install it only
on a machine where you trust the Lair app running as your user. Uninstalling the extension (or quitting Lair)
cuts the connection.

## Develop

```sh
npm run typecheck      # tsc
npm test               # unit tests for src/compute (vitest)
npm run test:e2e -- --chrome "<path to Chrome for Testing or Chromium>"   # real browser + fake native host
```

- `src/compute/` holds pure functions (JSON in, JSON out, no DOM or `chrome.*`). They are the planned seam for
  a Pruv-compiled WebAssembly module.
- `test/e2e/` launches Chrome for Testing with the unpacked build and a fake native host that plays the Lair side
  of the protocol. Branded Google Chrome ignores `--load-extension`, so use Chrome for Testing or Chromium
  (`npx @puppeteer/browsers install chrome@stable`). macOS and Linux only (Windows needs registry registration).

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

The names "Lair" and "Lair Browser Bridge" and the Lair logos are not covered by the license. A modified
build must use a different name and icon; see the
Lair trademark policy (to be published with the Lair source).

Contributing: [CONTRIBUTING.md](CONTRIBUTING.md) (commits are signed off under the DCO).
Security reports: [SECURITY.md](SECURITY.md).
