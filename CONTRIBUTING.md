# Contributing to PaperBridge

Check the [project license](LICENSE) before submitting a change. The [OpenList overlay](deploy/openlist/LICENSE) has separate terms. Keep third-party notices with the code they cover.

1. Read the [architecture](docs/architecture.md) and [security boundaries](SECURITY.md). Keep real desktop profiles and secrets outside the repository. Use the synthetic fixtures in `tests/fixtures`.
2. Install the Node version in `.node-version`, use `npm ci --ignore-scripts`, run `npm run check` and add a failing regression for each behavioral fix. Source tests also require Python 3.9+ and Git.
3. Keep the existing group and attachment keys, immutable revision, service owner binding and no-overwrite behavior. Audit new Zotero hooks on actual builds, cover them in the startup capability check and exercise them with native guard tests. Follow the [host upgrade checklist](docs/supported-builds.md#audit-a-new-distribution) before changing version bounds.
4. For changes to installation or lifecycle, check both native platforms using [the isolated procedures](tests/README.md). Report precisely which upstream boundaries were simulated.
5. Use a clean checkout for `npm run release:local`. Review the exported Git tree and archive checksums. Rebuild the XPI and Windows ZIP from the exported source before distribution. Never include private hostnames, session files, operator logs, raw account captures or cloud objects.

The local release command has no publication step. CI runs the checks and local rebuild only. Any public distribution needs a separate review of repository history, notices, dependency versions, contact channel and artifact provenance.
