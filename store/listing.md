# Store listing fields (Chrome privacy tab, Edge properties)

English text to paste into the dashboards. Chrome and Edge use the same wording. Change this file only when permissions or data flow change (PROTOCOL section 3).

## Single purpose

Connect this browser to the Lair desktop app on the same computer, so Lair can open, read, screenshot and operate browser tabs on the user's behalf, and the user can watch and drive those tabs from inside Lair.

## Permission justifications

debugger:
Every tab action (reading page text, taking screenshots, streaming the tab's screen into the Lair app, clicking and typing) is done with the Chrome DevTools Protocol through chrome.debugger. This lets the extension work with no content scripts and no host permissions. It attaches only to a tab the local Lair app asks for and to new tabs that such a tab opens (so that their dialogs can be answered in Lair), the browser shows its standard "is debugging this browser" bar while attached, and the user can press Cancel on that bar to detach at any time. Nothing is attached before Lair connects. If Lair quits, tabs already attached (and new tabs they open) can stay attached, with the bar showing, until the user presses Cancel or closes them; Lair can no longer read or control them.

nativeMessaging:
The extension's only connection is to the native messaging host com.lair.browser_bridge, which the Lair desktop app registers on the same computer. It is how Lair sends requests to the extension and gets results back. The host manifest allows only this extension's ID.

tabs:
Used to list, open, activate and close the tabs Lair works with, and to show their titles, URLs and favicons in Lair and in the extension popup.

tabGroups:
Tabs opened for Lair are put into a tab group named "Lair" in a separate window, so they are clearly marked and kept apart from the user's own tabs.

storage:
chrome.storage.session for runtime state: connection status, the IDs of tabs Lair opened or attached to, and the ID of the Lair window. chrome.storage.local for a random install ID and a copy of a random ID for the current browser run and those tab and window IDs (with the browser's internal IDs for the same tabs), so Lair keeps its tabs when the extension is updated; the copy is not used after the browser restarts. No page content or personal data is stored, and nothing is synced.

alarms:
A one-minute alarm wakes the service worker to reconnect to the Lair app if the connection dropped (for example after Lair restarts).

contextMenus:
Adds right-click items ("Send selected text / image / link / this page / visible screen capture to Lair") on http and https pages. Choosing one sends that item to the Lair desktop app on the same computer, where the user picks the conversation. The keyboard shortcut (manifest "commands", default Alt+Shift+L) and the popup's "Send this page" button do the same. Nothing is sent unless the user chooses one of these.

## Remote code

No, I am not using remote code.

Justification (if asked): All extension code is in the package. The extension never downloads or evaluates its own code. Lair's page.evaluate request runs an expression in the web page through the DevTools Protocol (Runtime.evaluate); it is a feature the local Lair app uses on a page, not code that changes the extension, and it never runs in the extension's own context.

## Data usage (Chrome)

Data collected (check these boxes):
- Website content: page text, screenshots and the live screen of tabs Lair works with, the page's console messages and download names when Lair asks, and the selected text, image or link the user chooses to send to Lair.
- Web history: titles and URLs of the tabs Lair works with.

Explanation: This data is sent only to the Lair desktop app on the same computer through Native Messaging, at the request of the user's Lair app or when the user chooses "Send to Lair". Password field values and cookies are never sent. The extension itself sends nothing to any server and keeps no page content after the browser closes (only the random IDs described under storage).

Certify all three:
- I do not sell or transfer user data to third parties, outside of the approved use cases.
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- I do not use or transfer user data to determine creditworthiness or for lending purposes.

Privacy policy URL: https://lair.one/privacy

## Other fields

- Category: Developer Tools (Chrome and Edge).
- Language: English (default), Korean.
- Homepage / support URL: https://github.com/elitekid/lair-browser-bridge (issues: https://github.com/elitekid/lair-browser-bridge/issues)
- Support email (Edge support contact, Chrome contact): hello@lair.one
- Visibility: Public.
- Pricing: Free.
