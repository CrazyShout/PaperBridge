# Verification scope

Version 0.12 supports existing profiles with a trusted group. The 0.11 results below apply to the earlier isolated launchers. Review [supported builds](supported-builds.md) before installing. The exact platform and build matter because the plugin uses internal desktop interfaces.

## Automated coverage

The [test guide](../tests/README.md) describes the reproducible checks. They exercise permission changes, operator renewal, invitation replay, withdrawal, cache integrity, retry behavior, conflict handling, installation and packaging. The public build adds checks for deployment-specific storage and the forwarding username. Normal CI uses synthetic records, local HTTP listeners and simulated upstream services. No personal library or cloud credentials are required.

## Desktop and service trials

The 0.12 in-place integration was exercised on macOS and Windows 11 x64 with Zotero 10.0.11. The [native daily driver](../scripts/native_daily.py) uses the compiled plugin in a signed-out fixture with two synthetic groups and a personal library. It covers device key generation, group routing, preserving an existing wrapper, and PDF, HTML and PNG handling. Live invitation redemption, service authorization, index refresh and on-demand retrieval of two missing PDFs were also observed on a daily macOS profile. Windows checks for this version used synthetic identities only.

Earlier builds were exercised on macOS and Windows with two accounts and five open-access papers. Both readers checked original file hashes, page counts, titles and annotation identity, text and positions. The exercise included missing desktop copies, cache hits and misses, application shutdown and service restarts. No live PDFs, account details, operating logs or deployment snapshots are distributed in this repository.

A separate capacity exercise used eight simulated members and a disposable OpenList Local mount. It checked queueing, repeated reads, concurrent uploads and final file hashes. The test does not establish throughput for eight unrelated users on an external storage provider. Provider latency, download bandwidth and cache warmth all affect the first open.

## Limits

- The public installers require an invitation issued with the configured SSH account. Ask your operator for a fresh file if an older invitation fails validation. An existing installation can continue using its launcher.
- Dedicated device enrollment relies on private delivery of a bearer invitation. It does not provide independent OAuth proof of the recipient. See [security](../SECURITY.md).
- Desktop integration does not cover mobile, unsupported builds, linked files or an entire personal library. Test on a small group and keep independent backups.
- Direct OneDrive and WebDAV modes are separate experiments with narrower verification. This release focuses on the managed service flow.
