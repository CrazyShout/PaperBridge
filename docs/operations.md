# Operations and recovery

This runbook assumes a trusted operator and the private directory from [service setup](../service/README.md). All paths passed to the CLI must be absolute. The host must have one current OpenList credential owner and one writer for each namespace. Use a dedicated test group until the release has passed a fresh authenticated exercise.

## Stable updates

Use the [Zotero update manifest format](https://www.zotero.org/support/dev/zotero_7_for_developers#updaterdf_updatesjson) and [GitHub latest release asset link](https://docs.github.com/en/repositories/releasing-projects-on-github/linking-to-releases). Keep the extension ID and the HTTPS feed URL stable. A fork needs its own ID, update source and release checks before distribution.

1. Update package, lockfile and plugin versions together. Review the runtime build list and version bounds before supporting a new Zotero build. Keep the feed bounds and package bounds identical. Run the [native checks](../tests/README.md) on the exact candidate.
2. Run `npm run release:local` from the clean reviewed commit. The build produces `dist/updates.json` from the exact packaged XPI. Verification checks the version, host range, download URL, extension ID and digest. Rebuild the source ZIP, compare outputs and wait for CI to pass on the same commit.
3. Create a draft for the matching version tag. Upload the versioned XPI, source ZIP, `updates.json` and `SHA256SUMS.txt`. Check draft bytes before setting the release as latest. Keep private deployment information, member guides with real group IDs and invitations outside the release. Publish only after review.
4. Confirm public access through the stable URL and verify a clean native update using `--published`. Every latest stable release needs the same asset name for `updates.json`. Leave prereleases outside this channel. If a fix is needed, publish a higher, tested version. Never replace bytes under a published version.

The desktop feed cannot update the private service. Upgrade and back up the service separately before relying on new server features. The 0.12 desktop requires a service that advertises multi-format support.

## Daily profile deployments

Use the [daily XPI instructions](installation.md) on each member's existing desktop. Back up the profile’s `paperbridge` directory and its corresponding `paperbridge-<profileId>` journal in the data directory alongside the Zotero library. Keep invitations, device keys and backups private. A lost activation response can be recovered by importing the same valid invitation on the original profile. Check the device record before reissuing. Revoke an abandoned enrollment.

After the first non-PDF publication, keep service and database versions together. An older PDF-only server cannot validate the new records. Do not roll back to an earlier database across new publications without preserving and reconciling the later objects.

## Sponsored devices in 0.11.0

Use the [operator options](../service/README.md#automatic-renewal-and-read-cache) to enable automatic renewal. The scheduler runs in the manifest writer. It uses the dedicated server-side key already registered for the administrator. No additional plaintext key file or desktop login is needed. Check the `sponsor` section of `status` for `result`, `checkedAt`, `expiresAt` and `due`. A successful renewal does not change legacy direct login deadlines. Direct-session warnings are separate. A failed renewal leaves its old deadline intact and the service will retry while still valid. For `sponsor_attention`, check network, administrator role, key scope, clock and duplicate enrollments. If expired, perform the manual renewal below on the original registration. A restore clears all device leases. No automatic renewal recreates a revoked device.

Removing the configuration option stops future extensions. Use `withdraw` for an immediate device withdrawal or `revoke` for the original enrollment and its devices. Neither operation deletes downloaded copies. If rolling back, restore the prior SSH helper, management command path and config together. The old service only knows direct expiry. Reconcile newer operations before any state restore.

## Inspect before touching state

```sh
private="$HOME/.paperbridge"
config="$private/config.json"
node service/cli.mjs status "$config"
```

The report is local and read-only. It inspects file metadata, SQLite integrity, references between operations and manifests, session expiry, writer-lock presence and staging usage. It does not need service tokens, open an API listener, contact Zotero or check cloud contents. Exit `0` means no local issues detected, `2` means review the listed issues, and `1` indicates a command or configuration failure. A writer lock alone does not prove availability. To verify the live path, use **检查服务连接** and open a known test PDF from a client with no cached copy.

| Issue | Action |
| --- | --- |
| `all_sessions_expired`, `expired_sessions`, `sessions_expiring_soon` | Review member access and renew before the next transfer. Check the host clock. |
| `uncommitted_operations` | Compare operation state with `uncommittedWithPublishedItem`. An item can already have a valid winner. Preserve both candidates and review the actual client task. |
| `staging_almost_full`, `staging_full` | Pause new publications and inspect capacity. Preserve candidate files. Increase the quota only if the host has sufficient space. |
| `invalid_database_references`, `database_integrity_failed`, `namespace_mismatch` | Stop writes. Keep the original database, key and staging together. Use a verified restore in another directory. |
| `restore_incomplete` | A partial restore is blocked. Keep the failed copy for diagnosis. Retry from a verified backup into a new empty location. |
| `object_missing` or `object_corrupt` on read | Do not create a new manifest for the same item. Verify the provider mount and restore the exact hash at the existing object path from an independent backup. |
| `writer_locked` on start | Verify the state path, service manager, running processes and open handles. A PID alone is insufficient. Only after establishing there is no writer, archive the stale lock privately. Never reset the database. |

## Small-host deployment

1. Before switching storage, check a synthetic upload, readback, download and retry after restart using the [Local driver](../tests/README.md#openlist-local-driver). Measure worst-case overlap on the actual host. The staging quota covers the manifest service only. Budget separately for SQLite, OpenList, caches, backups and OS overhead. In-flight unlinked downloads count toward admission but are invisible in a directory listing or CLI staging report.
2. Run the service and provider as separate unprivileged users. Bind both to loopback. Forward only the manifest port over an authenticated tunnel. Give members individual service sessions and restricted forwarding access. Keep provider tokens, SSH administration and OpenList management private. Disable general access logs containing signed URLs.
3. Pause desktop writes. Stop the old manifest service gracefully, confirm the writer lock clears and back up state. Stop the old OpenList before transferring any provider authorization over a protected channel. Keep one refresh owner. A previous refresh token may already have been consumed. Confirm the provider allows the intended group use before broader deployment.
4. Start the intended provider and then the writer. Test session identity, group permissions and a fresh upload and download before enabling automatic starts. Record observed cgroup memory, throttling, out-of-memory events and staging usage. Lower the limit for new pilot namespaces if capacity is tight.
5. For rollback, stop the new writer, retain all new records, stop its provider, then reconcile the latest working authorization and manifest state before starting the previous instance. A snapshot from before the switch can lack both newer credentials and newer publications. If uncertain, obtain fresh authorization. Never allow both instances to compete for refreshes.

## Renew or revoke a member

Stop the manifest process gracefully and wait for in-flight requests to finish. If a service manager automatically restarts it, stop it using that manager. Do not stop the entire WSL distribution. The OpenList process can remain running during session maintenance.

```sh
node service/cli.mjs renew "$config" "$private/session-member.json" \
  "$private/session-member-next.json" < "$private/dedicated-zotero-key"
node service/cli.mjs start "$config"
```

The previous session, including an expired one, only identifies an existing enrollment. A valid dedicated API key must verify the same account and original grant scope. A fresh output file is written before activation. If the command fails, do not distribute its output. On success the previous bearer is invalidated. Renewing preserves the operation owner. A read-only member stays read-only.

Deliver the new file privately. Members choose **工具 → PaperBridge → 更新服务会话**, paste the JSON into the hidden prompt, restart this Zotero profile and select **立即重试待办**. Only the direct predecessor is checked. Avoid rotating twice before a client has accepted the first update. Use the original configuration and owner when recovering an interrupted transfer.

For an intentional **permanent revocation** of one local service session, stop the writer and run the following command with its current service-session file. This command removes the local enrollment, so the same session cannot subsequently be renewed.

```sh
node service/cli.mjs revoke "$config" "$private/session-member.json"
```

The command preserves manifests, other enrollments, cached copies and provider files. It does not revoke a Zotero key or remove group membership. Handle those separately in the relevant account and group settings. Removing an account and revoking its upstream key are important if a credential was exposed. An offline copy cannot be recalled.

## Back up and restore

1. Pause client queues, close the relevant profiles and stop the service gracefully. Confirm the writer has exited. Keep the most recent client profile, data, queue, snapshots and conflict copies together. Preserve exact paths and ownership.
2. Create an offline service backup. The parent directory must be private. The final backup path must not exist.

```sh
node service/cli.mjs backup "$config" "$private/archive-001"
```

3. Store this backup in protected encrypted storage. It contains SQLite, the decryption key, staging and a SHA-256 inventory. The inventory detects accidental corruption. Keep an independent trusted copy of the inventory to detect replacement. **The archive excludes your cloud attachments, OpenList data, provider credentials, session JSON, client data and the service config.** Back those up separately. Never share the archive in an issue.
4. Restore to a fresh directory, away from the live state. The command compares the inventory, verifies copied bytes, checks SQLite references and verifies encrypted key material. It rotates the restored epoch and expires the restored sessions. It never switches the running service to the new directory.

```sh
node service/cli.mjs restore "$config" "$private/archive-001" "$private/restored-001"
```

5. Copy the config privately and change only its `stateDir` to the recovery directory. Use `status` with that copy. Expired sessions are expected. Recheck the current group membership, the latest provider authorization and the actual provider object hashes before granting access. Recover the current enrollment only after a fresh key check. Never restore an obsolete rotating refresh token over a newer one.
6. Keep exactly one active writer for the namespace. Start the restored instance only after the old one is stopped. Use an isolated empty client cache, let Zotero sync metadata, open an existing PDF and compare the attachment key, hash, annotation positions and notes. Confirm a single new test publication and restart the service. If a validation fails, pause clients before switching again.

## Upgrade and rollback

- Record the exact plugin, Node, Zotero BuildID, OpenList version, mount name and package checksums. Prepare local backups first. Do not change provider ownership, namespace, application version and service version simultaneously.
- Upgrade the service in a parallel code directory with its original state preserved. Use a disposable restored copy for local integrity checks before any cutover. Test a dedicated profile using manual publication first.
- Update one desktop at a time. Finish pending work, back up the current profile, and install the reviewed XPI from Tools → Plugins. Keep the previous XPI, configuration and matching state snapshot. Never downgrade a user database to force older software to open it.
- If rollback is needed, stop writers, reconcile every new object and operation since the snapshot, and preserve the newest credentials. A prior binary may not understand new blocked states or credential rotations. Prove recovery on a copy before activating a rollback.
- The [macOS template](../deploy/macos/README.md) is optional. WSL hosting depends on Windows availability and SSH reachability. Verify logon, reboot, sleep and wake separately during an approved maintenance window. Background service configuration alone does not establish continuous availability.

## Legacy official attachments

Gather SHA-256 values from all original copies privately. Resolve conflicting bytes explicitly before publication. Configure the same `standardHashes` mapping in the service configuration and the intended source profile while stopped. Keys use `GROUP_ID/ATTACHMENT_KEY` and values are 64 lowercase hex digits. Legacy client-only bare keys are read for single-group profiles only. Service baselines always require the group ID. Test one attachment before adapting more. Never reset an existing manifest to replace the original.
