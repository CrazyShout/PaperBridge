# PaperBridge manifest service

## Optional account recovery (0.22.0)

Follow the [activation and rollback procedure](../docs/operations.md#account-recovery-in-0220). The private `zoteroOAuthFile` option enables identity-only verification via the existing receipt endpoint. No callback is hosted on the relay. The existing sponsor credential stays on the relay. The new table stores account grants and encrypted contacts. No member library key is needed for recovery. The exported settings file conveys no private material or role.

The relay allows up to two concurrent identity exchanges, 12 starts per minute and 24 outstanding challenges, each expiring after five minutes. Responses are capped at 4096 bytes. Low-memory deployments defer identity exchange below 18 MiB of headroom. The regular receipt, revocation, membership and publication paths keep their own admission checks. The site allows 128 approved applications and up to 128 ordinary account grants plus the pinned owner.

## Member roles (0.22.0)

Use the [owner role controls](../docs/operations.md#change-a-role-on-an-approved-device) on the existing private management endpoint. This capability also works without identity recovery. A role change updates the device grant and any enabled account grant together. A role revision becomes stale when the account's active devices or permissions change. An earlier pending application cannot grant writing rights after the owner's read-only decision. The membership panel stores the last role change on the application, without any per-paper activity.

## Shared group paper counts (0.21.0)

Back up the service while stopped. Start the new service before installing the client upgrade. The new SQLite tables are additive. Rollback leaves the existing grants, publication cursor and client policies intact. A restored backup clears the derived counts. No storage adapter or public endpoint change is required.

An authorized administrator can opt into a group snapshot on the ordinary list request with both `X-PaperBridge-Stats: 1` and `X-PaperBridge-Papers: 1`. Preserve both headers on the private route. The response adds only `stats.papers` with `total`, `checked` (epoch milliseconds) and `stale`. With no usable snapshot both numeric values are null. Older clients and other management actions retain their existing contract.

A publication trigger adds a parent or standalone PDF once, within the same commit as the manifest. An interrupted upload has no effect. A cold start and authorized list reads reconcile publications against live Zotero [item lists](https://www.zotero.org/support/dev/web_api/v3/basics) using the [library version](https://www.zotero.org/support/dev/web_api/v3/syncing). Exclude trash, unrecognized items, non-PDF files and inactive parents. On an unchanged library and publication cursor one version check suffices. Otherwise check both the attachment and top-level versions, and refetch changed published PDF metadata in sets of at most 24. Merge or move operations are reflected at the next successful reconciliation.

Use one scan per service, at most 34 API requests per pass, no more than 512 KiB per response, at most 16,000 entries per version map and 96 SQLite rows per page. Incomplete pages, changed versions, foreground transfers, throttling or less than 24 MiB of headroom defer the count. A list request waits at most 2.5 seconds for statistics after authorization. A short cache of 30 seconds is invalidated by new publications. After a partial scan, retry by refreshing the panel. Larger libraries that exceed the limits keep a clearly marked stale or pending count. No full-library scan runs on a device heartbeat.

Each device still reports only three integers. Its reported total is the number of recognized papers, not the group's denominator. Aggregate counts cannot establish exact set membership or identify missing papers on a device. A count greater than the group total requires a fresh report. The common denominator is independent of device activity.

## Missing publications (0.20.0)

Upgrade the private manifest service before the clients. A managed session advertises `gapCheck: 1`. Only the authenticated, private route accepts `POST /v1/groups/<id>/gaps`. Never expose it on the public application endpoint. Allow `X-PaperBridge-Repair` on individual uploads.

The JSON body contains only `purpose` and `keys`. Up to 128 distinct attachment keys fit in 2 KiB. An indexed lookup identifies at most 24 absent keys to verify with Zotero per call. Continue after the returned `examined` prefix. A writable member may use `repair` for eligible records attributed to their own account. Only live write-enabled managers can use `admin` for creator labels and the count of unverifiable keys. Attachment names and titles are resolved locally.

Only one comparison runs at a time. Competing comparisons or elevated memory pressure can return `service_busy`. Respect retry delays. A comparison reads metadata only and creates no publication or gap table. Each repair uses an individual conditional upload with the policy generation and exact record version. Keep the manifest database and cloud objects backed up. An existing publication whose object has disappeared needs separate storage recovery.

## Device update reports and reminders (0.19.2)

Upgrade the service before using the new management fields. Stop writes and verify the backup. The next start adds a small SQLite table with at most one row per device. Revocation clears that row. No new port, job, external messaging service or package cache is needed.

- Preserve `X-PaperBridge-Update` on authenticated session requests. It contains only the automatic update setting, local check time in milliseconds, a fixed outcome code and an optional offered version. Missing or malformed reports leave transfers alone. The server accepts a report only after the live session check. Never log raw headers or request bodies.
- The authorized statistics view includes these fields on clients from 0.19.2. An absent report has no implied setting. An administrator can see only the managed devices already in that view.
- A `remind` management action accepts only a device ID and a target release. The sender verifies the public asset locally. The service revalidates both parties against Zotero, checks the sender's role and requires a target above the recipient’s last reported build and at most the sender's build. Device versions are self-reported. No arbitrary message, command or download URL can be supplied.
- Reminders are optional. The next eligible session carries an advisory response for that device only. Unmet group rules take precedence. An unsatisfied reminder expires after seven days. The toolbar can keep the reminder for up to an hour after first delivery. A completed response proves only that it was sent. A device can be reminded at most once every 24 hours.

## Version requirements (0.19)

With membership enabled, a new service has zero version rules. Update the server first and move devices to 0.19.0 or later through ordinary plugin updates. Only the pinned owner can edit a rule. Other administrators can review it. Later releases remain optional until explicitly configured.

Desktop requests carry `X-PaperBridge-Version`. Preserve it through reverse proxies. If the proxy uses a header allowlist, include `proxy_set_header X-PaperBridge-Version $http_x_paperbridge_version;` in the applicable Nginx location. A stripped version counts as unknown. The application and receipt endpoints support a bounded retry with a version in the request body for older proxies. Never accept contradictory versions.

An authenticated device gets the relevant policy with its ordinary session. Under an active requirement the server returns HTTP 426 with `update_required` and `X-PaperBridge-Minimum` to devices below the minimum or missing a version. A client can still cancel a pending request. The group policy covers enrollment, device sessions, index, publication, reads and management. Offline operators retain a recovery path. Version reporting is a compatibility signal. Every request still needs the usual authorization.

Keep up to 64 reminder or mandatory rules per site and group. The highest effective minimum applies. Pending rules use server time. Each edit checks the prior revision. Only the last reported version for a device is retained, with no additional per-file history. Release checks and package downloads run on desktops. The service keeps no XPI cache or release polling job. See [operations](../docs/operations.md) for a reset.

## Automatic uploads (0.14)

Upgrade the private service first and [configure the group policy](../docs/operations.md#group-upload-policy-in-014) through an authorized administrator device. The 0.13 group profile remains compatible. Existing server configurations default to manual publication. Keep the absolute size limit high enough for every existing file.

## Group-wide settings (0.13)

Follow the [operator runbook](../docs/operations.md) to opt into device approvals on an existing sponsored deployment. Group members may share the exported server profile. Keep legacy invitations private. A public proxy may route only the exact apply and receipt endpoints. Management and file transfer stay on the restricted connection.

## Daily desktop clients (0.12)

Use the [XPI installation guide](../docs/installation.md). The service accepts stored PDF and single-file HTML, PNG, JPEG, GIF and WebP attachments. Embedded images require a parent item. It verifies the current Zotero metadata, signature, size and digest, serves non-PDF content as a binary attachment, and uses `op.bin` alongside the legacy `op.pdf` layout. Daily clients send `X-PaperBridge-Formats: 2` when checking the index. PDF-only clients keep their original feed.

The default permits private groups. To opt into a closed-membership group, explicitly include its string ID in both `groups` and `closedMembershipGroups`. Members must still pass live roster and key checks. Open groups remain unsupported. Back up service state and configuration before upgrading. After any non-PDF publication, restoring the old binary alone would leave incompatible records.

Use a trusted macOS or Linux host and Node.js 24.24.0. Windows Zotero can reach a Linux service under WSL. The service uses built-in Node modules, no npm runtime packages, and one SQLite writer per namespace. Only the operator should control its operating-system account, service files and provider mount.

## Deployment settings

Each group operator provides their own infrastructure. The release has no default remote endpoint. Keep real configurations outside your checkout, backups of the checkout and release archives. The two example files contain only placeholders and loopback defaults.

| Private file | Fields to configure |
| --- | --- |
| [config.json template](config.example.json) | State directory, namespace, allowed groups, service port, desktop loopback port, restricted SSH username, storage mount, OpenList origin and token file, transfer limits |
| [request.json template](request.example.json) | Public IPv4 address, SSH port, verified Ed25519 host public key, issuer, recipient, one group and its publication grant |

Keep the same mount and namespace after first publication. The mount is a single component of up to 63 letters, digits, hyphens or underscores, starting with a letter or digit. The SSH account must use 1–32 lowercase letters, digits, underscores or hyphens, beginning with a letter or underscore. The account cannot be root. To use service mode without invitations, omit both `memberPort` and `memberUser`.

Distribute legacy per-device invitations only over a private channel. Its recipient can see the destination and the restricted account. The enrollment does not expose administrator credentials or the OpenList token. Do not upload completed examples, device files, invite files, logs or screenshots to GitHub.

## Prepare a test deployment

1. Create a dedicated **private** Zotero group with synthetic files. Both library editing and file editing must permit each member who will publish. Readers need access to the library. Assign the minimum practical permissions.
2. Prepare an isolated OpenList instance listening on `127.0.0.1`. Set `openlistMount` to the name of an isolated top-level mount such as `paperbridge` (mounted at `/paperbridge`), enable signed downloads and the local proxy, disable guest access and unrelated listeners, and check the configured root directory. Start with the Local driver if possible. The optional [OpenList exercise](../tests/README.md) creates its own temporary instance. It requires no account.
3. Keep the OpenList static server API token in a private file outside the checkout. A login JWT can expire or stop working after restart. A server token can be highly privileged, so keep this instance isolated. The add-on never receives that token or the provider's refresh token.
4. Create a protected configuration directory on local storage. In WSL, use the Linux filesystem. Copy the [example](config.example.json), then edit it privately.

```sh
umask 077
private="$HOME/.paperbridge"
mkdir -m 700 "$private"
cp service/config.example.json "$private/config.json"
chmod 600 "$private/config.json"
```

Replace both absolute paths, the immutable `storageNamespace` and the group list. Use a new namespace of 8–64 letters, digits, underscores or hyphens. Group IDs must be unique decimal strings. Keep `stateDir` separate from OpenList's data directory. Use `http://127.0.0.1:5244` or another exact HTTP loopback origin. The manifest listener defaults to `127.0.0.1:28475`. Keep secrets and configuration at mode `0600`, private directories at `0700`. The software does not repair unsafe existing permissions automatically.

## Enroll and start

Create a separate [Zotero Web API key](https://www.zotero.org/settings/keys/new) for the sponsoring group administrator, or per member for legacy direct sessions. Disable personal-library access and default group access. Grant only the configured private groups, with write access only where needed. The CLI enrolls all groups in its config. Every group must pass the requested permission checks. Avoid combining groups with different membership in one enrollment.

Use the service owner's account, a stopped manifest writer and a protected file for standard input. Never put an API key on the command line. Choose a new session filename for every enrollment. The server checks the key with Zotero and refuses to overwrite an existing file.

```sh
node service/cli.mjs enroll "$private/config.json" --write \
  --output "$private/session-member.json" < "$private/dedicated-zotero-key"
node service/cli.mjs start "$private/config.json"
```

Files produced by `enroll --output` or `renew` include the expected namespace and a numeric local port hint derived from the service port. For a different local forwarding port, specify it in the wizard's advanced options. The file does not create a tunnel or contain an SSH identity. Give each member a separate restricted connection to the manifest port only. Keep OpenList loopback-only.

Omit `--write` for a read-only member. Prefer `--output`. The legacy redirected-output mode sends a bearer to standard output and must never be used in logs or shared shells. Keep the sponsor session private on the server. Only direct-session users should receive their own session file. Sessions last 30 days. Distinct enrollments have distinct operation owners. Use [renewal](../docs/operations.md) for existing members with pending work.

## Member invitations

This optional pilot uses one restricted Linux SSH account, a trusted administrator and one file per device. Read [security limits](../SECURITY.md#single-device-invitations) first. Members still have to join the private Zotero group. The server checks the group owner or administrator's existing enrollment, the intended member and their effective permissions. It does not sign the member into Zotero.

1. Set a fixed `port` for the loopback service and add a distinct desktop `memberPort`, for example 28476, to the private config. Restart the updated service to create the invitation table. Keep the registered sponsor's direct session and its recovery material private. Only one current eligible enrollment may match the sponsor.
2. Set `memberUser` to a dedicated locked, noninteractive account such as `paperbridge_reader`. Use that exact name in the Match rule and keep the service account separate. Install `scripts/member_keys.py` as an executable owned by root, with root-controlled parents. The helper uses system Python and SQLite. The service account needs access to its private configuration and database. Adapt the following OpenSSH example at the end of the server configuration. Use the actual dedicated username, local manifest port, service account and absolute paths. Keep the OpenList listener inaccessible.
3. Check syntax with `sshd -t`, inspect the effective configuration with `sshd -T -C` for the dedicated and existing administrative users, keep a recovery session open, and reload only after verifying the restrictions. See [OpenSSH server configuration](https://man.openbsd.org/sshd_config.5) and [authorized keys](https://man.openbsd.org/sshd.8).

```text
Match User paperbridge_reader
    AuthenticationMethods publickey
    PasswordAuthentication no
    PubkeyAuthentication yes
    AuthorizedKeysFile none
    AuthorizedKeysCommand /opt/paperbridge/bin/member_keys.py /srv/paperbridge/config.json %u %k
    AuthorizedKeysCommandUser paperbridge
    AllowTcpForwarding local
    PermitOpen 127.0.0.1:28475
    PermitListen none
    AllowStreamLocalForwarding no
    AllowAgentForwarding no
    GatewayPorts no
    PermitTunnel no
    X11Forwarding no
    PermitTTY no
    PermitUserRC no
    MaxSessions 0
    ForceCommand /bin/false
```

As the service account, copy [request.example.json](request.example.json) to a private `request.json` under `$private`, mode 0600. Replace the sample values with a reachable public IPv4 address, the SSH port, the verified first two fields of the server's Ed25519 public host key, and numeric Zotero IDs. Leave `write` false unless the user needs to publish and the group permits both library and file editing.

```json
{
  "issuer": "ADMIN_USER_ID",
  "recipient": "MEMBER_USER_ID",
  "groupId": "PRIVATE_GROUP_ID",
  "write": false,
  "host": "PUBLIC_IPV4",
  "sshPort": 22,
  "hostKey": "ssh-ed25519 SERVER_PUBLIC_KEY"
}
```

```sh
node service/cli.mjs invite "$private/config.json" "$private/request.json" "$private/device.paperbridge"
```

The operator can issue and withdraw while the service runs. Save the printed invitation ID and deadline privately. Send only the individual file through an authenticated private channel. Its key and code stop admitting new devices after the first successful claim, at sponsor expiry or after 24 hours. Each device generates its own key and service secret. Delete all copies of the invitation after activation. The desktop plugin uses the operating system's OpenSSH client and the pinned host key. It neither edits the user's SSH configuration nor requires a separate cloud client.

To cancel an unclaimed invitation or disable a device, put `{"inviteId":"ISSUED_UUID"}` into a private mode 0600 receipt and run the following.

```sh
node service/cli.mjs withdraw "$private/config.json" "$private/receipt.json"
```

Devices depend on sponsor renewal. Renew the original enrollment before expiry, maintaining its owner ID. Revoke the specific device if it should stay disabled across sponsor renewal. Replacing a device creates a new operation owner. Inspect pending uploads before changing profiles. An interrupted installation after redemption requires withdrawal and a fresh invitation. Never send a key, receipt, private profile or server configuration to support.

## Automatic renewal and read cache

These private configuration options are disabled by default. They apply to a single running service. Upgrade the SSH helper and management commands together with the service. Keep the original dedicated enrollment available to the operator for manual rotation.

```json
{
  "autoRenewSponsor": "ADMIN_NUMERIC_USER_ID",
  "readCacheBytes": 33554432,
  "warmRecent": 5,
  "warmLinks": 5
}
```

- `autoRenewSponsor` requires `memberPort` and exactly one matching non-restored enrollment. At startup and every six hours the service checks whether renewal is needed. On first activation and within seven days of expiry it requires a fresh check of the original Zotero identity, administrator role, private groups and enrolled rights. On success the server records a 30-day device authorization in SQLite. Failure cannot extend access. Already expired authorizations require manual recovery. Direct bearer expiry and one-use claim deadlines stay unchanged. `status` reports device sponsorship separately from direct sessions. A withdrawn device stays withdrawn. Stop the writer before manual key rotation or backup.
- `readCacheBytes` requires low-memory mode and a staging budget of at least this amount plus one maximum file. The limit is 64 MiB, with at most 32 idle entries. Signed content is streamed through a private unlinked file and checked against the original manifest. An upload can reuse the verified cloud readback. Each use checks bytes again and obtains fresh authorization before sending the PDF. Idle entries yield to staging demand, expire within one hour of initial insertion and disappear on shutdown. Same-item waiters can reuse a larger file directly without keeping it idle. At most eight bound downloads are admitted, including a draining cache response and at most seven waiters. With the 100 MiB pilot and cache enabled the queue timeout is 180 seconds. A slow cloud can still cause a retry.
- `warmRecent` optionally reads at most five recent committed publications on startup, limited to the cache budget. It needs the two preceding options. The service checks sponsor and attachment access first. It stops scheduling new reads when foreground traffic occupies the reader. A read already in progress can delay the next request. No desktop receives a PDF from this step. A user opening an older or evicted file still waits for storage. Previously verified original bytes may be available until eviction even if the upstream file is lost. Revoke access at the group or device level.
- `warmLinks` is optional and defaults to zero. Set it to an integer from 0 through 12 on a low-memory OpenList relay with an automatically renewed sponsor. After startup body warming and at 15-minute intervals when idle, the service checks up to the configured number of recent standalone PDFs at least 128 KiB in size. It scans at most the last 1,024 publications, in publication order, skips bodies already cached and checks live administrator and item access before preparing a link. Each preparation uses a signed loopback HEAD without downloading a PDF. A busy pass stops and can retry at a later interval. Link preparation consumes provider and Zotero requests, and upstream cache reuse depends on the driver. Set it to zero to disable background preparation.
- The relay keeps at most 64 opaque OpenList signatures in process memory for up to 59 minutes of reuse. Signatures are keyed by immutable object path. A verified foreground read with caching enabled can also populate this table. A cached signature rejected with HTTP 401, 403 or 404 triggers one fresh lookup before any body is accepted. Redirects remain forbidden. Each member still needs their own live grant. A prepared link does not count as a body cache hit.
- `X-PaperBridge-Cache` reports `hit`, `miss`, `shared` or `bypass`. The storage phase includes local digest verification for a hit. A zero staging directory count excludes unlinked open descriptors. Monitor service memory including file cache and host available memory under load. See [operations](../docs/operations.md).

### Adaptive memory use

In low-memory mode, the relay checks available memory every second and on cache returns. It uses the least headroom reported by the process, the host and accessible Linux cgroup v2 limits. Each group, including parent slices, is measured against its own usage and the smaller of its high and hard limits. The configured cache size is always an upper bound. Setting it to zero still disables retention.

| Headroom on descent | Additional idle limit | Headroom to relax one step |
| --- | --- | --- |
| Below 48 MiB | 24 MiB | 56 MiB |
| Below 18 MiB | 8 MiB | 26 MiB |
| Below 10 MiB | 0 | 18 MiB |

The relay immediately evicts least recently used idle entries above the new limit. It keeps active reads charged to staging until they finish. The two tightest levels also suspend new response overlap. Below 36 MiB the relay cancels speculative work, including queued link preparation, background links and startup body warming. Interrupted startup work can resume when idle after at least five seconds at 44 MiB or more. Each increase in the idle limit also requires five seconds of sustained recovery. No system limits change.

On Linux with 10 to under 80 MiB of headroom, returning a verified file of at least 256 KiB can release clean filesystem pages while retaining the descriptor. The optional GNU coreutils helper at `/usr/bin/dd` receives only an unlinked, service-owned file, uses a zero-block cache hint and runs at most once concurrently. The service still evicts idle entries if the hint is unsupported. Page release is advisory. Budget for active streams, process memory and storage services separately.

## Network and API

After enrollment use `Authorization: Bearer <service session>` and the exact loopback Host. Browser Origin requests are rejected. The service rejects redirects and ignores arbitrary provider download URLs. Do not set up a public reverse proxy.

| Method and path | Result |
| --- | --- |
| `POST /v1/activate` | With member mode enabled, exchanges a one-time code, matching identity fields, device public key and bearer digest for the device grant. |
| `GET /v1/session` | Official user, namespace, group grants, expiry and size cap. Direct rotations also include the previous token digest for continuity checks. |
| `GET /v1/groups/<id>/items/<key>/metadata` | Checked key, version, parent and a boolean indicating official file metadata. An omitted `mimeType` means PDF. Other types are explicit. |
| `GET /v1/groups/<id>/items/<key>` | Schema 1, immutable revision 1, or `404 not_published`. |
| `GET /v1/groups/<id>/items/<key>/content` | Verified attachment with exact Content-Length for the default transfer or the negotiated format below. Missing committed bytes return `503 object_missing`. |
| `PUT /v1/groups/<id>/items/<key>` | Stored attachment bytes, matching Content-Type, exact Content-Length, `X-Operation-ID` UUID, `X-Content-SHA256` and `X-Parent-Key`. The parent is empty for a top-level attachment. |

A session can advertise `publicationIndex: 1` and `boundReads: 1`. Send `GET /v1/groups/<id>/changes?since=0` for the first page. Use the returned cursor for subsequent requests. Each response carries at most 24 filtered manifests, a cursor and a continuation flag. Empty pages may advance when candidates are no longer visible. The service allows two concurrent page checks. Bound attachment requests include `X-PaperBridge-Reader` (member ID, slash, namespace) and `X-PaperBridge-SHA256`. The bearer is still mandatory. The default wait limit is 20 seconds. See the cache section for the large-file pilot. The low-memory response reports separate admission, storage and recheck durations with `Server-Timing`, plus the waiting time with `X-PaperBridge-Queue-Ms`.

### Group activity and coverage

With `activityFeed: 1`, authenticated group devices can request `GET /v1/groups/<id>/uploads?before=0`. Use the returned positive `next` as the next exclusive upper bound until it is null. Visibility is checked for every page. Empty filtered pages may still have a continuation. Each entry carries the original uploader's Zotero ID, attachment key, MIME type, size and nullable server commit time in milliseconds. The result omits credentials, contact fields, names, cloud paths and download history.

An up-to-date member may attach `X-PaperBridge-Coverage: present/total/received` to a changes request using its durable cursor. The server accepts bounded integer counts for the current device only when no later page exists. It stores a single latest snapshot per device. The owner’s own management response can also contain its current device summary in `ownerUsage`. This field is omitted for delegated administrators. These self-reported aggregates are advisory. Inform members before rollout. See the [member guide](../docs/membership.zh-CN.md).

### Queued PDF downloads

On a low-memory OpenList relay with a body cache, the scheduler re-evaluates the local manifest and cache expiry at each admission. It ranks bound requests with a matching digest in the following order.

1. Cached files up to 2 MiB.
2. Other cached files up to 8 MiB.
3. Uncached files up to 2 MiB.
4. Uncached files up to 4 MiB and larger cache hits.
5. Other uncached files, followed by requests without a matching manifest and digest.

When every waiter has a verified cache candidate, the relay prefers a different device from the last admission, then uses the size order above. This lets other members make progress when a single desktop queues several hits. A duplicate cannot borrow the file being sent. The rotation state is transient and the bypass limits below always take priority.

Ties retain arrival order. An older request can be passed by at most two later admissions. Once it has waited eight seconds it cannot be passed again. This applies to every skipped waiter, even when an earlier response is still draining. The time limit governs priority and does not guarantee a start time. Disconnects remove pending requests. The original timeout and the ninth-request busy response still apply. Adjacent handoff of an oversized immutable file takes precedence and stays bound to the intended waiter.

A first standalone PDF over 4 MiB that fits the cache and has neither a cached body nor a prepared signature can collect other arrivals for 50 ms. Later arrivals do not extend that timer. An active provider body is never interrupted for another reader. Clients cannot supply a priority or size. The service rechecks session, permission, manifest and integrity on the delivery path. Scheduling state is in memory and contains no reading history.

With OpenList, low-memory mode and a nonzero `readCacheBytes`, each foreground turn can start at most one link preparation. Each waiter gets at most one attempt. If an attempt expires, the next turn can prepare another file even while that waiter remains queued. Only one preparation runs at a time. It targets a different, digest-pinned standalone PDF of at least 128 KiB that fits the cache. Duplicates, cached bodies, known signatures, packs and incompatible requests are skipped. Preparation reserves no queue position. The existing queue limit, timeouts and spool budget remain unchanged. Only one foreground download can read a provider body at a time.

Once a digest-pinned cache hit or a completed provider read passes its own SHA-256 and live access checks, it may finish sending while a different bound request starts. This overlap is limited to one cache-eligible PDF up to 8 MiB, with at least 48 MiB of process-available memory and no pending uploads or index queries at handoff. The earlier descriptor stays charged to the spool until returned. A duplicate of that file cannot advance into a fresh cloud read. The next request performs all of its own checks. A ninth request receives the existing busy response.

The waiting device checks the key, group and item sequentially using one of four Zotero slots. These checks can overlap the current reader's admission. When both readers need cold directory lookups, the waiting reader lets the foreground obtain its signature first. Its own lookup and signed HEAD can then overlap the foreground GET. The total preparation budget is eight seconds, including any handoff. The `warmLinks` setting controls the separate background scan.

On admission a reader with sufficient headroom can finish its own pending lookup within 250 ms of handoff. Otherwise the relay cancels it. An interrupted HEAD can leave the completed lookup with that reader for the exact immutable object. An explicit HEAD rejection discards the hint. Neither path skips admission, integrity checks or the final online permission check. Queue preparation never starts a second provider body.

### Recovering a stalled OpenList body

For a digest-pinned standalone PDF on a bound low-memory connection, the relay monitors the response body from the local OpenList proxy. The watchdog starts after response headers arrive. Five seconds without a chunk, a premature end or a transient socket interruption can trigger recovery. Disk writes and downstream client waits do not count towards these timers.

The relay can replace a working but persistently slow first response once. Two consecutive upstream read windows of at least 1.5 seconds each must contain at least three chunks each and both rates must be at most 640 KiB/s. At least 1 MiB must remain. At the faster observed rate, the remaining time must be at least five seconds and at least twice the initial signing and header time plus a two-second allowance. The eight-second check below 128 KiB/s with at least 256 KiB left also remains available.

Both speed checks stop at the 2 MiB replay limit. They share the initial lookup and header retry budget and the backend's ten-second cooldown. On a memory-managed relay they require at least 28 MiB of headroom, no critical pressure, and no competing publication or feed. A replacement that stays slow continues without further rate-based restarts. A genuine disconnect can still use the remaining recovery allowance.

The relay closes the old body, revalidates access online, obtains a new proxy signature and asks for the remaining bytes. It makes at most two recovery attempts under the existing transfer deadline. The initial lookup, all body requests and signature refreshes share that deadline. Each partial reply must match the requested byte range and original length. If a provider ignores Range, the relay can discard at most 2 MiB of duplicated prefix in total. A mismatched reply fails closed. The file must pass the original full SHA-256, type, length and final permission checks before delivery.

Recovery preserves the original scratch reservation and in-memory hash state for one running download. It does not persist partial documents. A disconnected desktop, a closed Zotero process or a relay restart requires a new download. Upload verification, packed ranges, background warming and unbound clients keep their existing behavior. The watchdog does not address slow header lookup or transport from the relay to the desktop.

### Negotiated PDF downloads

When a low-memory OpenList service advertises `sealedReads: 1` and `boundReads: 1`, a client with WebCrypto may request `X-PaperBridge-Sealed: 1` on a bound, digest-pinned GET. Both sides restrict this to individual PDFs from 128 KiB through 16 MiB. An absent response marker means ordinary content. Shared reads, other sizes and older peers keep the existing transfer protocol. Cache hits use the ordinary body format unless gzip is separately negotiated.

A sealed response without compression carries an exact length of file size plus 72 bytes. After the ciphertext come a 12-byte IV, a 16-byte authentication tag, three unsigned 32-bit big-endian timing values in milliseconds (admission, storage, recheck), and a fresh 32-byte key. The algorithm is AES-256-GCM with the manifest SHA-256 as 32 bytes of additional authenticated data. Timings are diagnostic only. Use the existing trusted SSH connection. This protocol offers no protection against disclosure of a complete response. Never log response bodies.

The relay withholds the entire trailer until provider verification and live permission checks succeed. It checks the session again on key release and repeats the online check after a send stall longer than five seconds. Failure after the response begins closes the stream. The desktop discards incomplete or invalid responses, verifies the authenticated message before creating a temporary file, then performs normal SHA-256 verification. Device totals count file bytes only. The server keeps its original spool limit and one foreground provider read.

When the server advertises `gzipReads: 1`, compatible Windows clients can also send `X-PaperBridge-Gzip: 1` on these requests. The matching response marker permits a chunked body. Cache hits use HTTP gzip when the client accepts it. For sealed reads, level-one gzip runs **before** encryption and the 72-byte trailer follows the ciphertext. The client limits the sealed payload to the pinned size plus 64 KiB and the trailer, authenticates before inflation and enforces the original exact length and digest after decompression. The relay charges original bytes, uses stream backpressure and does not keep extra compressed copies. Ordinary unmarked transfers retain their exact-length checks.

Zotero calls are limited to `/keys/current`, group detail, bounded group item batches and group item detail under `https://api.zotero.org`. The key, membership, private group policy and item are checked independently. Read grants can be cached up to 60 seconds. Writes bypass the grant cache at admission and publication. A file download also rechecks authority after the provider read. Known denials invalidate cached grants for the key. A lost membership can still leave downloaded bytes on a device.

Official responses are bounded to 1 MiB and 15 seconds. The authority limits concurrent upstream requests to four and observes `Backoff` and `Retry-After` delays. See [Zotero Web API rate limiting](https://www.zotero.org/support/dev/web_api/v3/basics#rate_limiting). Writes are serialized, up to eight admitted or queued. By default two content responses can be in progress. Low-memory mode permits one foreground download plus the bounded cache overlap described above. An overloaded transfer returns `503 service_busy` and a retry hint.

### Optional second Windows connection

For negotiated member sessions with `pairedReads: 1`, the daily Windows client can open an additional pinned SSH forward to the same destination. It uses the next local loopback port and the existing device key. The local port must be available and distinct from the service port. The client starts the main GET immediately. It offers an auxiliary transfer at 4–16 MiB on a cold connection and from 3 MiB if a forward is ready or opening. The service can claim an authenticated offer at the first encrypted block of a miss or after live checks on a hit. Otherwise the client disposes of the unused offer while continuing on the primary. Cold setup has a five-second deadline. A ready forward gets 2.3 seconds to negotiate. Neither deadline blocks the primary GET. The third forward may start only after the second connects.

Single-stream progress for supported PDFs from 1 MiB can trigger background SSH setup after at least 256 KiB and 210 ms at an estimated rate up to 3 MiB/s. A sample at or above 4 MiB/s suppresses offers for 30 seconds until a later slow sample. Sealed transfers sample payload bytes across the active lanes before decryption and decompression. Ordinary streams use bytes delivered by the browser and exclude file writes. The client keeps no file or account history for this estimate. A failed listener backs off for one minute. The second forward closes after 15 seconds idle.

The relay can offer one device a 20-second lease for a third connection using `X-PaperBridge-Boost`. The client uses only the first ten seconds after receiving the grant. It waits for the second listener to connect and for a slow sample of at least 256 KiB over 210 ms or more, up to 2.5 MiB/s. On a cache miss or bypass it skips samples below 768 KiB/s because the provider may be limiting the transfer. A qualifying sample can refresh the eight-second idle timer without starting another process.

On a subsequent 4–16 MiB transfer the client can offer an independent `X-PaperBridge-Third` ID while the third forward finishes an existing handshake. The authenticated request requires a successful pinned connection, a live grant and the same account. The main transfer proceeds immediately. A late handshake cannot send an unused offer after the main response has declined it. A capacity refusal on the third path backs off for three seconds. SSH failures retain the one-minute backoff.

The extra forward uses the next local port after the second one. The relay checks the device, room for at least 28 MiB, pending work and queue state before granting, accepting and using the third path. It requires a matching second connection and an idle queue before splitting data. The total waiting socket cap stays at eight. Only an echoed third ID changes the stripe width. No additional cloud read, file buffer or VPS listener is used. Budget for SSH processes and socket memory outside the service cgroup.

Rehashing a cache hit can briefly bring its clean file pages back into RAM. For a hit of at least 8 MiB with both authenticated offers waiting and 18 to under 30 MiB of headroom, the relay may request page release during the live permission check. It keeps exclusive ownership of the unlinked descriptor. It waits for both operations to finish, measures actual headroom again and uses the normal 28 MiB rule. A failed or unsupported page hint leaves the verified file usable. A pressure check failure suppresses the optional path.

For a 3–16 MiB PDF the device offers a fresh 128-bit random hexadecimal `X-PaperBridge-Pair` on a bearer-authenticated `GET /v1/paired` with the auxiliary loopback Host. The server accepts one pending offer per device, eight in total, for up to 190 seconds. It echoes the identifier and sends 1,024 zero bytes so Gecko can resolve the response before the main GET begins. No document bytes are sent by the offer alone. The primary bound GET must present the same bearer and identifier and request gzip and sealing. If its response omits the identifier the client cancels the offer and uses the ordinary response.

When the primary echoes the identifier, both cache hits and misses use one compressed, sealed stream. Consecutive 64 KiB blocks alternate between the primary and auxiliary responses, starting on the primary. Only the final block can be short. The full 72-byte trailer stays on the primary after its last block. The client strips and validates the auxiliary preamble, interleaves into its existing capped buffer and checks both lengths before authentication. A failed stream discards the transfer. No additional reader slot, spool reservation, cloud read or usage event is created by pairing.

For compressed responses, one input buffer is reused only after the gzip write callback has finished. The output is drained concurrently. Cancellation wakes any producer waiting for a verified block. This applies to both checked cache entries and the sealed path. The link and range retry limits stay the same.

### Optional exact PDF lookup for Baidu

The [OpenList v4.2.9 overlay](../deploy/openlist/README.md) lets a loopback deployment locate one immutable PDF with a single metadata request. Enable it explicitly on one mount, namespace and group, then set `"baiduExactReads": true` in the private low-memory relay configuration. Keep the flag off on an ordinary installation. Members do not change Zotero settings. Both the relay and OpenList must opt in. A full read still passes through the signed proxy, a bounded scratch file, SHA-256 verification and the final live permission check.

A foreground cold miss may overlap a single DNS lookup for the fixed redirect host with the metadata request when memory permits. Queued metadata, idle scans and retries never request this preparation. The existing header and body recovery budgets still apply. The optional read path does not change upload probes, the published manifest, packs or the client protocol.

### Waiting for proxy headers

For a bound foreground PDF the relay allows 3.8 seconds for a cold lookup, 2.6 seconds for a cold GET and 1.4 seconds for a GET with a verified link hint before considering a replacement. Lookup, response headers and sustained low speed share one proactive replacement under the original deadline and one ten-second cooldown per backend. A received response ends the pre-header retry window. A replacement requires memory headroom, a live client and renewed authorization. Recovery from a disconnected body remains separate. A speculative queue HEAD never consumes the foreground retry allowance.

An idle link scan gives the first lookup and HEAD 5.4 seconds combined, with at most 3.4 seconds for the HEAD. Each timed-out entry in the configured window (at most twelve) can be revisited once, serially, with fresh authorization and a 6.8-second budget. A completed lookup can supply its short opaque signature for the second pass on that same object. The relay keeps no provider URLs and downloads no PDF bodies in this scan. A rejected or incomplete response cannot populate the shared signature cache. New foreground work and memory pressure take priority.

With at least 48 MiB of headroom, the first pass can check the next candidate's live administrator and attachment permissions while waiting for the current HEAD. Only one sequential Zotero check runs ahead. No extra storage request starts until the previous one ends. The relay rechecks the sponsor lease and object at handoff. A foreground download, write or index query interrupts the link scan. A later idle scan can try again. The second pass stays serial.

### Permission checks on small relays

On low-memory relays the [official API transport](official-pool.mjs) negotiates HTTP/2 over verified TLS with `api.zotero.org`. Key, group and item checks can share one handshake. An old connection can finish its streams after GOAWAY while one new session handles new work. Server push and dynamic header compression tables are disabled. The transport marks the API key and path as sensitive. It limits the HTTP/2 session memory setting to 2 MiB, caps response bodies at 1 MiB and closes idle sessions after 30 seconds. The session setting does not cap overall process memory.

If a valid TLS negotiation lacks HTTP/2, the relay uses its HTTPS agent with up to four sockets, three idle. It never downgrades on a certificate failure or replays a received response on another protocol. Both paths share one system address lookup and reuse its results for 30 seconds. A lookup still pending after 350 ms can start one additional lookup. Failed lookups are discarded.

The relay checks the live key, group membership and attachment before releasing a download. A foreground GET still waiting for headers at 1.6 seconds can be cancelled and retried once within the original 15-second deadline. In a parallel check both companions must have completed successfully before cancelling the last request. This avoids retrying into shared congestion. On a reused HTTP/2 session the relay can act earlier after at least three successful timing samples for that request type. The early threshold is 1.5 times the smoothed header time with a floor of 500 ms for key and group checks or 680 ms for attachments. Thresholds of one second or more disable early recovery. The estimator retains three aggregate timings and capped sample counts.

The relay stops the old attempt before rechecking the local session and reusing the same request slot. Only one recovery per authority may start in ten seconds. Saturation, insufficient headroom, disconnection, explicit backoff or a failed companion check suppress recovery. A replacement can cost time if the original is about to finish or the upstream remains slow.

An isolated HTTP 502 or 504 during a parallel foreground read can use this same allowance. The relay discards the error body and waits up to 650 ms for the other two checks to succeed. It requires a live session, an unused recovery allowance, no `Retry-After` or `Backoff` header and enough memory. Only the failed GET can be repeated. All three checks must pass validation before delivery. Redirects, denials, throttling, malformed success responses, writes, sponsor checks and background work never qualify for this exception.

On a relay with an adaptive memory budget, a bound device opening `GET /v1/session` can use the same allowance for a failed key or group GET. An HTTP 500, 502 or 504 without a backoff instruction can trigger one retry after 750 ms within the original 15-second deadline. The two checks run sequentially, so they do not use the attachment latency heuristic. A live device, matching session, idle transfer queue and at least 28 MiB of spare memory are required. If the retry fails or permissions change, the session check fails. A successful session check cannot replace the final live attachment check.

### Upload latency on low-memory relays

The relay still accepts one upload body at a time. When slots are available, it overlaps the official key, group and attachment lookups for metadata and write checks within the existing limit of four concurrent Zotero requests. Both write checks require fresh results. A denial, upstream delay or incomplete result can prevent publication.

For a new single-file operation in streaming mode, the relay refreshes the dedicated directory listing before sending the file. A confirmed empty listing with an explicit zero total avoids an extra lookup for a file that has never been uploaded. An incomplete listing blocks the upload. A retry looks up the original path first. Uploads retain the original layout, no-overwrite flag, independent full readback, and final live check before commit. No new client settings or data migration are needed.

### Small attachment packs (0.15)

A low-memory service with membership and a range-capable backend advertises `smallPacks: 1` in authenticated sessions. A compatible desktop batches automatic publications from one device, group and policy generation. Older clients still publish individual items. Clients talking to a server without this capability use the original protocol.

- Each request carries 2–8 synced attachments, up to 1 MiB each and 2 MiB in aggregate plus an eight-byte header. The group limit is checked per member. Larger items, manual uploads and singletons use the individual path. There is one shared writer for both paths.
- `PUT /v1/groups/<group>/packs` uses the current automatic policy generation, a bounded JSON array in `X-PaperBridge-Pack` (key, parent, MIME, size, SHA-256, operation UUID and item version), and a binary body. The body consists of the ASCII bytes `PBPACK1`, a newline and each immutable snapshot in order. The server derives all extents and file paths. It refreshes key, group and per-item metadata before storage and before commit, checks each signature and digest, and verifies the complete remote object.
- The on-disk layout is versioned separately from the client protocol. Original `pb1` packs remain at `<group>/<first item>/<first operation>/pack.bin`. New `pb2` packs use `<group>/packs-<bucket UUID>/<first operation>.bin`. The private SQLite reference records the logical per-item path, layout, anchor, first operation, offset, total and digest. The changes feed, manifests and responses remain per item.
- A group reserves up to 128 new pack slots per directory. Reservation and staging share a transaction. Abandoned operations keep their slots. Retries reuse the stored references even after rotation or restart. Only the latest directory path is cached. Every attempt refreshes the full listing and rejects incomplete results. An existing file still requires complete readback and verification. Uploads keep the no-overwrite flag.
- The client wakes local metadata waits on Zotero's sync finish event, which may also fire on failure. All items must still have synced metadata. A scheduled network retry retains its original deadline. The service overlaps independent Zotero checks when capacity permits, using at most four upstream requests at once. Storage writes remain serial.
- Back up the state directory before deploying. After the first `pb2` reservation, use a service and audit tools that support both formats. A 0.15.0 service cannot recover those operations.
- On a read miss the service requests only the desired byte range and validates its bounds and digest. When the provider returns a full response the relay discards the prefix in a stream, stops at the requested end and sends only the verified file to the member after checking current permissions. Cache slots are per attachment and count toward the existing disk budget. No provider URL, other attachment data or pack index is returned to the requesting client.

## Integrity and capacity

Clients bind operations to one user, profile and attachment. The service records an owner, item, original parent, size and SHA-256 for each admitted operation. Individual cloud paths follow `/<openlistMount>/<namespace>/<group>/<attachment>/<operation UUID>/op.pdf` for PDFs and use `op.bin` for other formats. Publication uses a synchronous upload, no overwrite, full verified readback, a fresh permission check and a SQLite transaction. Replays must present the original bytes. A wrong parent, different bytes or unverified provider result cannot replace a published manifest.

The default file limit is 64 MiB, with a configurable upper bound of 512 MiB. The default service staging quota is 512 MiB. OpenList API calls use a 60-second timeout. With a cap of 100 MiB or higher the upload and streaming download timeouts increase to 480 seconds. The default buffered mode may hold multiple bounded PDF copies simultaneously. Keep the limit low on small hosts. A successful new publication reclaims only the scratch it just created. Recovery candidates, failed cloud writes and preexisting files remain for review. There is no cloud delete or automatic garbage collector.

## Small hosts

Set the following fields in the private service configuration to opt in. Use the same file size limit on the desktop. Choose a fresh namespace for the pilot, or first verify all existing objects fit the new limit.

```json
{
  "lowMemory": true,
  "maxBytes": 104857600,
  "maxSpoolBytes": 268435456
}
```

This example accepts 100 MiB inclusive. One byte more returns HTTP 413 with `pdf_over_limit`. The 256 MiB shared disk allowance covers new upload snapshots, failed candidates and concurrent download scratch space. It must hold at least one maximum-sized file. Leave space for two plus recovery candidates if uploading and reading together. Temporary contention returns HTTP 503 with a retry hint. Full retained storage returns HTTP 507. Disabling the option restores the buffered path. Keep both listeners private. See [operations](../docs/operations.md#small-host-deployment) and [test results](../docs/validation.md).

## Private state

The SQLite file stores token hashes, manifest fields, operation bindings and encrypted dedicated keys. The separate 32-byte key file is necessary to read those keys. Loss of either file or pairing them incorrectly prevents normal startup. Treat state backups as sensitive. Read [daily operations and disaster recovery](../docs/operations.md) and [security](../SECURITY.md) before any deployment.

[Architecture](../docs/architecture.md) · [Client setup](../docs/installation.md) · [Checks](../tests/README.md)
