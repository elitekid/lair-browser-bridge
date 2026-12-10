# Contributing

Thanks for helping with Lair Browser Bridge.

## Before you start

- Read [AGENTS.md](AGENTS.md) for the project rules (layout, the protocol document as the source of truth,
  no new runtime dependencies, no new permissions without a protocol change).
- Message formats and behavior are defined in [docs/PROTOCOL.md](docs/PROTOCOL.md). If your change needs a
  different behavior, change the document first.
- For a security problem, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## Checks

Run these before sending a pull request:

```sh
npm run typecheck
npm test
npm run test:e2e   # needs Chrome for Testing or Chromium
npm run build
```

Popup text goes into both `static/_locales/en` and `static/_locales/ko` in the same change.

## Developer Certificate of Origin (DCO)

Every commit must be signed off. By signing off you certify the
[Developer Certificate of Origin 1.1](https://developercertificate.org/): that you wrote the change or have
the right to submit it under the project's license.

Add the sign-off with `git commit -s`. It appends a line like:

```
Signed-off-by: Your Name <you@example.com>
```

Use a name and email you are willing to make public. Pull requests with unsigned commits cannot be merged.

## License and name

Contributions are licensed under the [Apache License 2.0](LICENSE), the same as the project. The license does
not cover the names "Lair" and "Lair Browser Bridge" or the Lair logos; see the
[Lair trademark policy](https://github.com/elitekid/lair/blob/main/TRADEMARKS.md).
