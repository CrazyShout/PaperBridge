# PaperBridge manifest service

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

These three private configuration options are disabled by default. They apply to a single running service. Upgrade the SSH helper and management commands together with the service. Keep the original dedicated enrollment available to the operator for manual rotation.

```json
{
  "autoRenewSponsor": "ADMIN_NUMERIC_USER_ID",
  "readCacheBytes": 33554432,
  "warmRecent": 5
}
```

- `autoRenewSponsor` requires `memberPort` and exactly one matching non-restored enrollment. At startup and every six hours the service checks whether renewal is needed. On first activation and within seven days of expiry it requires a fresh check of the original Zotero identity, administrator role, private groups and enrolled rights. On success the server records a 30-day device authorization in SQLite. Failure cannot extend access. Already expired authorizations require manual recovery. Direct bearer expiry and one-use claim deadlines stay unchanged. `status` reports device sponsorship separately from direct sessions. A withdrawn device stays withdrawn. Stop the writer before manual key rotation or backup.
- `readCacheBytes` requires low-memory mode and a staging budget of at least this amount plus one maximum file. The limit is 64 MiB, with at most 32 idle entries. Signed content is streamed through a private unlinked file and checked against the original manifest. An upload can reuse the verified cloud readback. Each use checks bytes again and obtains fresh authorization before sending the PDF. Idle entries yield to staging demand, expire within one hour of initial insertion and disappear on shutdown. Same-item waiters can reuse a larger file directly without keeping it idle. Queueing remains bounded to seven waiting and one active read. With the 100 MiB pilot and cache enabled the queue timeout is 180 seconds. A slow cloud can still cause a retry.
- `warmRecent` optionally reads at most five recent committed publications on startup, limited to the cache budget. It needs the two preceding options. The service checks sponsor and attachment access first. It stops scheduling new reads when foreground traffic occupies the reader. A read already in progress can delay the next request. No desktop receives a PDF from this step. A user opening an older or evicted file still waits for storage. Previously verified original bytes may be available until eviction even if the upstream file is lost. Revoke access at the group or device level.
- `X-PaperBridge-Cache` reports `hit`, `miss`, `shared` or `bypass`. The storage phase includes local digest verification for a hit. A zero staging directory count excludes unlinked open descriptors. Monitor service memory including file cache and host available memory under load. See [operations](../docs/operations.md).

## Network and API

After enrollment use `Authorization: Bearer <service session>` and the exact loopback Host. Browser Origin requests are rejected. The service rejects redirects and ignores arbitrary provider download URLs. Do not set up a public reverse proxy.

| Method and path | Result |
| --- | --- |
| `POST /v1/activate` | With member mode enabled, exchanges a one-time code, matching identity fields, device public key and bearer digest for the device grant. |
| `GET /v1/session` | Official user, namespace, group grants, expiry and size cap. Direct rotations also include the previous token digest for continuity checks. |
| `GET /v1/groups/<id>/items/<key>/metadata` | Checked key, version, parent and a boolean indicating official file metadata. An omitted `mimeType` means PDF. Other types are explicit. |
| `GET /v1/groups/<id>/items/<key>` | Schema 1, immutable revision 1, or `404 not_published`. |
| `GET /v1/groups/<id>/items/<key>/content` | Verified attachment with exact Content-Length. Missing committed bytes return `503 object_missing`. |
| `PUT /v1/groups/<id>/items/<key>` | Stored attachment bytes, matching Content-Type, exact Content-Length, `X-Operation-ID` UUID, `X-Content-SHA256` and `X-Parent-Key`. The parent is empty for a top-level attachment. |

A session can advertise `publicationIndex: 1` and `boundReads: 1`. Send `GET /v1/groups/<id>/changes?since=0` for the first page. Use the returned cursor for subsequent requests. Each response carries at most 24 filtered manifests, a cursor and a continuation flag. Empty pages may advance when candidates are no longer visible. The service allows two concurrent page checks. Bound attachment requests include `X-PaperBridge-Reader` (member ID, slash, namespace) and `X-PaperBridge-SHA256`. The bearer is still mandatory. The default wait limit is 20 seconds. See the cache section for the large-file pilot. The low-memory response reports separate admission, storage and recheck durations with `Server-Timing`, plus the waiting time with `X-PaperBridge-Queue-Ms`.

Zotero calls are limited to `/keys/current`, group detail, bounded group item batches and group item detail under `https://api.zotero.org`. The key, membership, private group policy and item are checked independently. Read grants can be cached up to 60 seconds. Writes bypass the grant cache at admission and publication. A file download also rechecks authority after the provider read. Known denials invalidate cached grants for the key. A lost membership can still leave downloaded bytes on a device.

Official responses are bounded to 1 MiB and 15 seconds. The authority limits concurrent upstream requests to four and observes `Backoff` and `Retry-After` delays. See [Zotero Web API rate limiting](https://www.zotero.org/support/dev/web_api/v3/basics#rate_limiting). Writes are serialized, up to eight admitted or queued. By default two content responses can be in progress. Low-memory mode permits one. An overloaded transfer returns `503 service_busy` and a retry hint.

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
