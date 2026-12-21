# Verification scope

PaperBridge is an early release for trusted private groups using dedicated Zotero profiles. Review [supported builds](supported-builds.md) before installing. The exact platform and build matter because the plugin uses internal desktop interfaces.

## Automated coverage

The [test guide](../tests/README.md) describes the reproducible checks. They exercise permission changes, operator renewal, invitation replay, withdrawal, cache integrity, retry behavior, conflict handling, installation and packaging. The public build adds checks for deployment-specific storage and the forwarding username. Normal CI uses synthetic records, local HTTP listeners and simulated upstream services. No personal library or cloud credentials are required.

## Desktop and service trials

Earlier builds were exercised on macOS and Windows with two accounts and five open-access papers. Both readers checked original file hashes, page counts, titles and annotation identity, text and positions. The exercise included missing desktop copies, cache hits and misses, application shutdown and service restarts. No live PDFs, account details, operating logs or deployment snapshots are distributed in this repository.

A separate capacity exercise used eight simulated members and a disposable OpenList Local mount. It checked queueing, repeated reads, concurrent uploads and final file hashes. The test does not establish throughput for eight unrelated users on an external storage provider. Provider latency, download bandwidth and cache warmth all affect the first open.

## Limits

- The public installers require an invitation issued with the configured SSH account. Ask your operator for a fresh file if an older invitation fails validation. An existing installation can continue using its launcher.
- Dedicated device enrollment relies on private delivery of a bearer invitation. It does not provide independent OAuth proof of the recipient. See [security](../SECURITY.md).
- Desktop integration does not cover mobile, unsupported builds, linked files or an entire personal library. Test on a small group and keep independent backups.
- Direct OneDrive and WebDAV modes are separate experiments with narrower verification. This release focuses on the managed service flow.
