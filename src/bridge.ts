// MV3 service worker entry (AGENTS.md structure rule 1). Listeners are registered synchronously at top level;
// the dispatch of req/evt messages to src/handlers lives in NativeLink (src/native.ts).

import { installBadge } from "./handlers/badge";
import { installMarks } from "./handlers/mark";
import { createHandlers } from "./handlers/index";
import { installShare } from "./handlers/share";
import { KEEPALIVE_ALARM, NativeLink } from "./native";

const link = new NativeLink();
link.setHandlers(createHandlers(link.emit, link.connected));
installShare(link.connected, link.request);
installBadge();
installMarks();

chrome.runtime.onStartup.addListener(() => {
  void link.ensureAlarm();
  link.ensure();
});
chrome.runtime.onInstalled.addListener(() => {
  void link.ensureAlarm();
  link.ensure();
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) link.keepalive();
});

void link.ensureAlarm();
link.ensure();
