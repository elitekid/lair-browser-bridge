# Review notes (test instructions for store reviewers)

Paste the block below into Chrome "Test instructions" and Edge "Notes for certification". English only.

Chrome test instructions have a 500-character limit. Short version typed into the Chrome draft:

> No login needed. Companion to the Lair desktop app (lair.one). Without Lair the popup shows "Install and start Lair" and the extension attaches to no tab and sends nothing; this is expected. Full test: install Lair from lair.one and start it; the popup shows "Connected to Lair". Ask Lair to open a page: it opens in a "Lair" window with the debugging bar. Press Cancel on the bar to detach.

---

Lair Browser Bridge is a companion extension for the Lair desktop app (https://lair.one/). It has no features of its own without that app.

Without the Lair app (expected result):
1. Install the extension and click its toolbar icon.
2. The popup shows "Install and start Lair" with a "Download Lair" link. This is correct: the native messaging host com.lair.browser_bridge is not registered yet.
3. In this state the extension attaches to no tab, reads nothing and sends nothing. The right-click "Send ... to Lair" items only show a "not connected to Lair" notice in the popup. The debugger, tabs and tabGroups permissions are used only after the Lair app connects.

With the Lair app (optional full test, macOS / Windows / Linux):
1. Download Lair from https://lair.one/#install and start it. It registers the native messaging host for this extension's ID.
2. The popup changes to "Connected to Lair".
3. Ask Lair's AI to open a web page. A separate "Lair" window opens with the tab in a "Lair" tab group, and the browser shows its "is debugging this browser" bar on that tab. That bar is the debugger permission at work (reading the page, screenshots, clicks and typing through the Chrome DevTools Protocol).
   If a page in that window opens a new tab or window, the extension attaches to it as well, so that a dialog (alert, confirm, prompt) it shows right away can be answered in Lair.
4. Press Cancel on the bar: the tab detaches and Lair is told. Quitting Lair stops all access; a tab that was attached can keep the bar until you press Cancel or close it.
5. On any web page, select some text, right-click and choose "Send selected text to Lair" (contextMenus permission). Lair receives it and lets you pick the conversation.

No account or login is needed. No content scripts, no host permissions, no remote code; data goes only to the local Lair app (see https://lair.one/privacy).

---

## Edge certification note

Use the same block for "Notes for certification". Edge-specific points:
- The Edge build gets its own extension ID. The Lair app allows both the Chrome Web Store ID and the Edge Add-ons ID in the host manifest, so the connected test works in Edge too once that Lair version is installed.
- Edge shows its own debugging bar while a tab is attached; Cancel on it detaches the same way.
