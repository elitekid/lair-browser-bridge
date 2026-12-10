# Security Policy

Lair Browser Bridge lets the Lair desktop app read and operate browser tabs, so security reports are taken
seriously.

## Supported versions

Only the latest version published on the Chrome Web Store and Microsoft Edge Add-ons receives security fixes.

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately through GitHub:
[Report a vulnerability](https://github.com/elitekid/lair-browser-bridge/security/advisories/new)
(Security tab, "Report a vulnerability").

Include the browser and operating system, the extension version, the steps to reproduce, and what an attacker
could do. Do not include real cookies, passwords or page contents from your own accounts.

## What to expect

- We acknowledge the report within 7 days.
- We send a first assessment (accepted or not, and severity) within 14 days.
- For an accepted report we aim to ship a fix within 90 days and agree on a disclosure date with you. Credit is
  given in the release notes unless you ask otherwise.

## Scope

In scope: this extension (the code in this repository), its Native Messaging protocol
([docs/PROTOCOL.md](docs/PROTOCOL.md)) and its permission use.

Out of scope here: the Lair desktop app and its native host (report those to the Lair project), and the
browser's own "is debugging this browser" behavior.
