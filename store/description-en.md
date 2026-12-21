# Store description (English)

Short description (from `static/_locales/en/messages.json`, 132 chars max):

> Connects this browser to the Lair desktop app so Lair can read and operate tabs.

The Lair link is the public Lair site https://lair.one/ (our own domain, so moving its hosting needs no store resubmission). Lair is downloadable at https://lair.one/#install.

## Detailed description

Paste everything between the lines below into the store's description field.

---

Lair Browser Bridge connects this browser to the Lair desktop app on the same computer. With it, the AI tools inside Lair can work in your real browser, and you can watch and take over those tabs from inside Lair.

What it does
- Lair can open tabs, read page text, take screenshots, click and type in the tabs it is using.
- Lair shows the tab's screen live, and you can drive it with your own mouse and keyboard from inside Lair.
- Tabs the AI opens go to a separate "Lair" window and tab group, so your own tabs are not taken over.
- Send selected text, an image, a link, the whole page or a capture of the visible screen to a Lair conversation from the right-click menu, a keyboard shortcut (Alt+Shift+L) or the popup.
- Tabs Lair is using get a thin blue edge and an "In use by Lair" tag, and a badge on the toolbar icon.
- The toolbar popup shows whether Lair is connected and which tabs Lair is using, and can disconnect them.

What you need
- A Chromium-based browser: Chrome, Edge, Brave, Naver Whale, Vivaldi or Chromium, on macOS, Windows or Linux.
- The Lair desktop app: https://lair.one/
- Start Lair once; it registers a small native helper with the browser. The extension then connects by itself. There is no pairing step.
- Without Lair the extension does nothing and the popup says "Install and start Lair".

Privacy and safety
- The extension talks only to the Lair app on this computer, through the browser's Native Messaging. It does not send anything to any server.
- No content scripts, no host permissions, no remote code. Tabs are driven with the browser's DevTools Protocol (the "debugger" permission).
- While Lair drives a tab, the browser shows its "is debugging this browser" bar. Press Cancel on that bar to detach at any time.
- Once Lair is running, it can read and operate any tab, including tabs you are signed in to. Install this only on a computer where you trust the Lair app.

Open source (Apache-2.0): https://github.com/elitekid/lair-browser-bridge
Privacy policy: https://lair.one/privacy
Support: hello@lair.one

---
