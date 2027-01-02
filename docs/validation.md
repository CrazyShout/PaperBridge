# Verification scope

Versions 0.12 through 0.22 support existing profiles with a trusted group. The 0.11 results below apply to the earlier isolated launchers. Review [supported builds](supported-builds.md) before installing. The exact platform and build matter because the plugin uses internal desktop interfaces.

## Account recovery and roles in 0.22.0

The desktop tests use signed-out, disposable profiles and synthetic users. They exercise the actual plugin bundle, key generation, loopback callback, permission controls, reader isolation, role changes, confirmation cancellation and layouts at four widths. Browser navigation, the provider's reply and the SSH peer are simulated in these native cases. Separate tests exercise the real service, SQLite, device allowlist, role changes during publication and account withdrawal. A separate Mac exercise verified an identity-only response from Zotero with a local test service. That result covers identity exchange, not any particular deployment or member.

## Zotero 11 upgrade in 0.21.1

On macOS and Windows 11 x64, the 0.21.0 package was inactive on Zotero 11.0 and 11.0.1. The same signed hosts loaded the unmodified public 0.21.1 XPI and exposed the connection and update menus. Zotero 10.0.11 remained usable. See the [native matrix](supported-builds.md).

A disposable session on each host ran the compiled plugin with a fixture bootstrap. Each 11.x run passed 174 daily checks and 21 component cases, including the active library tab and a window initially containing only a reader. Each 10.0.11 run passed 167 daily checks and 20 component cases. Substituting later version metadata and removing a storage hook tested both continued operation and the update-only fallback. These substitutions simulate future releases. The optional direct-provider Mac test used the native login manager and a simulated Graph service.

In a separate trial, existing test accounts on the two desktops used isolated copies of their test data and their existing service authorizations. Each went from Zotero 10.0.11 with PaperBridge 0.21.0 to Zotero 11.0.1 with the disabled plugin. Installing the public 0.21.1 XPI in place and restarting restored access without another approval. Each fetched a missing PDF from the test service, verified a 13-page document in the native reader and verified the hashes of five test files. No new upload was requested. This trial exercised the read path and retained credentials. It did not repeat a production migration, account sign-in or a new cloud upload.

## Shared paper totals in 0.21.0

In a separate group record the initial paper and publication totals. Publish one PDF under a new parent while another device is offline. Read the changed group total with the old device report. Allow the receiver to acknowledge the attachment feed before syncing Zotero, then sync metadata alone, then open the file. Check three separate changes in the directory, recognized rows and available PDFs. Verify the downloaded bytes and repeat in the opposite direction.

Check multiple PDFs on one parent, a trashed attachment and parent, restoration, a moved attachment, no report, outdated counts, old services, interrupted statistics, concurrent refreshes and low memory. Inspect only aggregates in member telemetry. Use the test library for all publication and trash operations. Confirm the original test policy and unrelated records are preserved.

## Desktop views in 0.20.1

Run the native daily fixture on both supported desktop builds. Check alignment, scrolling, keyboard navigation, local diagnostics, role changes, account switches and delivery of a repaired file. Verify that a local status check leaves the queue unchanged and opens no new service request. The authorized missing-publications shortcut must run the normal live check and select the correct attachment key.

For a separate live exercise, use an isolated group and existing provider storage. Publish and replace a same-name attachment, check the manager’s status view and verify the receiving desktop obtains the new hash. Confirm that the member sees publication history without management controls. Check the optional version setting without issuing a rule or sending a reminder.

## Missing uploads in 0.20.0

1. Use two distinct writable accounts on the supported native desktops in a disposable group. Keep the live provider separate from production. Save the starting policy and verify the old ledger.
2. Upload one test PDF, trash the attachment and import different bytes with the same filename and a new key. Suppress only the new add notification in the fixture. Sync metadata. Confirm the prior client leaves no upload task after a restart.
3. Verify the administrator sees the new key, filename and actual adding account. The deleted key must stay out of the list. Open the unavailable attachment on the other device and confirm the task is a download.
4. Start the new client where the original exists. Interrupt one request before sending, allow retry and check a single committed publication with the new SHA-256. Verify the waiting receiver obtains that hash and the missing row clears. Repeat with the roles of sender and receiver reversed.
5. Exercise overlapping comparisons, check throttling and memory, and download existing originals on both devices. Restore the prior test mode and move only the sample items to the trash. The immutable test publications remain in test storage.

This exercise reproduces a missed local event. It cannot identify why a particular third-party tool missed an event or recover an original that is absent from all accessible devices.

## Update checks in 0.19.2

On each supported platform, use a disposable profile with the native update timer recently fired. Observe an automatic request to the public feed about five seconds after UI readiness. Repeat on the same local day and check that the startup request is skipped. Exercise a global opt-out, a per-extension opt-out and a valid upgrade with a known package digest. Keep the native security checks enabled. Separately simulate a failed request and verify the next successful result replaces the error.

In an isolated membership group, send a reminder from the owner to an older test device. Confirm a second click is rate limited, the recipient still has normal access, and the administrator sees pending, sent and updated states. Verify that another device is unaffected and group rules did not change. Check that raw error text and private URLs never reach the management panel.

## Device summaries in 0.19.1

On both desktop builds, check the authorized list with current, lagging and missing reports. Confirm that exact publication counts appear only in the correct device’s details. Exercise a reorder on refresh, multiple devices for the same user, missing version reports, early invitations, the owner’s protected device and long text at narrow widths. Verify that expanding a row makes no management request. Test revoke confirmation on a synthetic device only.

## Version requirements

Use an isolated membership group. Verify that an old approved device can connect with no rules and with a reminder. Require the current owner build and check that an older client receives HTTP 426, while a current client still verifies its downloads. Remove the rule and check the original older device again. Confirm the upload policy and device grants remain unchanged.

On a disposable desktop, test the owner form, a corrupt release, a delayed rule and removal without GitHub access. Test the member prompt with a simulated next patch on an isolated HTTPS origin. Closing it must leave the transfer gate in effect and preserve local files. Check the installed version, ID and package digest. A wrong digest, incompatible host, wrong replacement version or missing feed must leave the original installation intact.

## Automated coverage

The [test guide](../tests/README.md) describes the reproducible checks. They exercise permission changes, operator renewal, invitation replay, withdrawal, cache integrity, retry behavior, conflict handling, installation and packaging. The public build adds checks for deployment-specific storage and the forwarding username. Normal CI uses synthetic records, local HTTP listeners and simulated upstream services. No personal library or cloud credentials are required.

## Desktop and service trials

The 0.18 desktop checks cover upload history visibility, pagination, missing dates, account changes and an administrator's progress ring. The live test uses two isolated desktop profiles, a test group, a temporary HTTPS application forward, real Zotero grants and Baidu storage. It checks automatic publication in both directions and downloads into empty local paths. Eight concurrent connections on two computers exercise scheduling separately from eight simulated identities. Timings end at local delivery, before PDF rendering. The optional OpenList changes are specific to version 4.2.9. See the [build and test procedure](../deploy/openlist/README.md).

0.17 was exercised on macOS and Windows 11 x64 in Zotero 10.0.11. Native fixtures covered multiple matching groups, long labels, explicit choice, cancellation and isolation. The two-account pilot used a dedicated test group, a temporary HTTPS forward for the application and receipt, and real Baidu Netdisk storage through OpenList. Each desktop automatically published two small files and retrieved the other pair separately. The original five papers passed SHA-256 verification on both devices. Timing measures retrieval into empty local paths, excluding rendering. Remote cache state and bandwidth affect results.

For 0.16.1, the native Zotero installer loaded the public XPI on macOS and a separately exported test-group XPI on Windows 11 x64. The two signed-in test profiles used separate copies of their local data. Windows submitted a new member request and macOS matched the copied verification text to the device before approval. Automatic receipt collection and restart preserved the grant. The test site used a temporary loopback HTTPS front end for application and receipt traffic to the live private test service. This did not exercise an Internet-facing enrollment gateway.

Each desktop automatically published one PDF and one HTML sample to Baidu Netdisk through OpenList. The other device retrieved both on demand. An independent cloud check verified two whole packs and four range reads. The native driver exercised the packaged plugin code with fixture-specific file picker, message and confirmation handling. No production group requests were approved in this test.

The 0.16 checks exercise role-filtered summaries, interrupted transfers, idempotent publication, packed payloads, eight concurrent device grants, index acknowledgement and revocation. The macOS and Windows native drivers also verify the responsive administrator view. Device activity is a five-minute estimate. A completed server response cannot establish that a reader opened a document.

The 0.15.1 automated tests start a directory with 124 simulated entries and submit eight full packs under eight distinct device grants. They check the 128/4 split, restart the service and replay all original operation IDs without duplicate writes. A separate test revokes one waiting device and checks that the other seven succeed. These checks use local storage fixtures. The native two-account load test measures concurrency separately from identity isolation.

For 0.15.0, two authenticated test accounts on macOS and Windows submitted four concurrent pack requests each through the native transport to an isolated low-memory OpenList service. Each pack contained eight deterministic HTML fixtures of 256 KiB. The service committed 64 individual records in eight objects, with full object verification and separate per-file range checks. This exercises eight concurrent uploads from two accounts. The separate local test uses eight distinct simulated device grants and revokes one while queued. The test suite covers partial data, restart, backup, old clients and independent attachment access. Native dialog checks cover pending requests, approved devices and upload policy at three panel widths.

For 0.14, two authenticated test accounts on macOS and Windows 11 x64 used the packaged plugin code with an isolated driver on Zotero 10.0.11. Five prior papers stayed out of the queue. Each device added a new test copy of a different paper. The opposite device fetched each from an empty local path and verified its digest. One test restarted Zotero before metadata sync. The ordinary member received the owner’s switch to manual. Additional native tests used synthetic fixtures, including manual fallback, images, single-file snapshots and a personal-library copy. An in-flight policy change was tested with local SQLite and simulated cloud storage.

The 0.13 plugin was exercised in temporary Zotero 10.0.11 profiles on macOS and Windows 11 x64. The native driver checks the form, role selection, confirmation prompts, approval downgrade, rejection, revocation, library isolation and sample files with simulated users and responses. The service tests use a real SQLite store and synthetic upstream data. A separate live owner check covered profile export, a self-test application, receipt retrieval, prevention of self-review and withdrawal. This does not establish that a second real member completed enrollment.

The 0.12 in-place integration was exercised on macOS and Windows 11 x64 with Zotero 10.0.11. The [native daily driver](../scripts/native_daily.py) uses the compiled plugin in a signed-out fixture with two synthetic groups and a personal library. It covers device key generation, group routing, preserving an existing wrapper, and PDF, HTML and PNG handling. Live invitation redemption, service authorization, index refresh and on-demand retrieval of two missing PDFs were also observed on a daily macOS profile. Windows checks for this version used synthetic identities only.

Earlier builds were exercised on macOS and Windows with two accounts and five open-access papers. Both readers checked original file hashes, page counts, titles and annotation identity, text and positions. The exercise included missing desktop copies, cache hits and misses, application shutdown and service restarts. No live PDFs, account details, operating logs or deployment snapshots are distributed in this repository.

A separate capacity exercise used eight simulated members and a disposable OpenList Local mount. It checked queueing, repeated reads, concurrent uploads and final file hashes. The test does not establish throughput for eight unrelated users on an external storage provider. Provider latency, download bandwidth and cache warmth all affect the first open.

## Limits

- Legacy isolated installers require an invitation issued with the configured SSH account. Ask your operator for a fresh file if an older invitation fails validation. An existing installation can continue using its launcher.
- Dedicated device enrollment relies on private delivery of a bearer invitation. It does not provide independent OAuth proof of the recipient. See [security](../SECURITY.md).
- Desktop integration does not cover mobile, unsupported builds, linked files or an entire personal library. Test on a small group and keep independent backups.
- Direct OneDrive and WebDAV modes are separate experiments with narrower verification. This release focuses on the managed service flow.
