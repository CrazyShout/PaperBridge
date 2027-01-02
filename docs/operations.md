# Operations and recovery

This runbook assumes a trusted operator and the private directory from [service setup](../service/README.md). All paths passed to the CLI must be absolute. The host must have one current OpenList credential owner and one writer for each namespace. Use a dedicated test group until the release has passed a fresh authenticated exercise.

## Account recovery in 0.22.0

Account recovery is optional. A site without an OAuth credential file keeps device approval. No new public route or database server is required. Use a disposable group for the first deployment. Keep the same site ID, sponsor enrollment, SSH host key, namespace and attachment policy.

1. Register a dedicated PaperBridge application with [Zotero](https://www.zotero.org/oauth/apps). Choose Browser and set the callback to exactly `http://127.0.0.1:43119/paperbridge/zotero`. The browser and plugin run on the same machine. This loopback endpoint exists only during the browser step. Leave the VPS firewall and Zotero Local API unchanged. Do not enable third-party callbacks or reuse the credentials of a different app.
2. Store the Client Key and Client Secret as strings in an operator-owned JSON file outside the checkout, served files, storage mount and SQLite state directory. The only fields are `clientKey` and `clientSecret`. Use a private directory (0700) and a regular file (0600) owned by the service user. Use a secure input method, never a shell argument or an XPI. Add a top-level `zoteroOAuthFile` setting with its absolute path to the private service configuration. Group files are unchanged.
3. Check that the existing sponsor and owner device are valid. Audit earlier manual approvals and withdraw any that should not allow re-entry. Back up the stopped writer and configuration. Start the upgraded writer, then install the new plugin on the test machines. Active human approvals populate account grants. Pending, rejected, expired, revoked and unclaimed invitations provide no grant. A conflict between manual reader and member decisions resolves to reader for future recovery. Administrator authority stays with the explicitly approved device.
4. Verify the public proxy still allows only the two existing exact POST paths. Keep request bodies, header values, callback URLs and authorization codes out of logs. Allow the relay to contact only the fixed Zotero HTTPS OAuth endpoints for this flow. In a separate test installation select **用 Zotero 账号恢复**. Follow the [identity-only flow](https://www.zotero.org/support/dev/web_api/v3/oauth). Check the site, app, account and the absence of library permission prompts. Stop if the service asks for a personal library key. A different browser account must fail. Never authorize an unsolicited link.
5. Confirm the new device has a different ID and that pending counts do not increase. Exercise one permitted read, one write and a read-only denial. Repeat with an earlier pending application. Test account revocation while verifying. Verify that the replacement cannot change a policy, and that the original management device remains active. Verify both systems behind the actual proxy before announcing availability.

**Confirm a replacement administrator.** For a previously approved administrator, the recovered writable device can request a five-minute code from 更多操作 → 获取管理核对码. The original owner verifies the person's identity and device number privately, then opens 已授权 → 刷新 → 详情 → 确认管理权限. Enter the code and review the confirmation. A successful confirmation grants administrator authority only to that device. On the new computer, check the service connection to refresh the role. A new code, five failed attempts, or a service restart invalidate the previous code. The pinned owner cannot be moved by this process.

**Retire or revoke.** In a current management panel, 移除这台设备 preserves the account grant, even for the last device. A new verification can add a fresh device. Use 撤销账号权限 when the person should lose all access. It removes the account grant, ends pending applications and invalidates the sponsor's invitations for this user and group. Local copies are unaffected. Reviewers cannot approve their own applications or revoke their own account. The pinned owner can retire a secondary device. Restore owner authority separately as described under device approvals. The old 撤销权限 action and operator withdrawal clear re-entry on the last active device. Use the latest panel for account removal.

**Failure and rollback.** A restart discards in-progress OAuth attempts. Repeat the browser step. If the acknowledgement was lost after commit, check the existing receipt. Never clear the profile while confirming an operation. For emergency rollback, remove the top-level file setting and restart. A rollback disables recovery and keeps issued devices and account data. Revoke unwanted grants before rollback. Keep the current SQLite state. The offline restore process disables authorizations including account grants. It does not back up the external OAuth application file.

## Change a role on an approved device

The private management route offers role editing to the pinned owner, including on services without OAuth. It checks the device, scope and current role revision again after any online checks. The service requires a successful first device connection before promotion. It verifies current group write permissions for any increase. Administrators may still review first-time member requests but cannot promote members, edit the owner or lift an owner-imposed read-only restriction.

Go to 已授权 → 详情 → 成员角色, select the intended role, then choose 保存角色. Check the device ID before confirming. Administrator access is specific to the selected device. Changing to member or reader withdraws administrator privileges across the account and updates all its approved devices in this group. Read-only also restricts old invitation devices. It never activates a pending invitation. Switching back to member leaves legacy invitations under operator control. Other groups and the Zotero website are unchanged. Ask the recipient to use 检查服务连接 to refresh their menu.

## Upgrade an approval service to 0.19

Stop the writer, take a verified backup, then update the service in place. Keep the original namespace, device grants and group settings. At first start, the service adds two small tables for per-group rules and each device’s last version. No rule is active by default. Check an approved 0.19.0 owner session and verify an older device can still connect. In the owner panel, confirm that the minimum is unrestricted. Check that the public application proxy passes the version header before setting a requirement.

Move 0.18.0 and older devices to 0.19.0 or later first. They cannot display the new prompt and will see a generic error if blocked. Test a rule only in a separate group. For normal rollback, select the affected version and restore 可选. Ensure that any remaining minimum is intentional.

If the owner cannot connect, stop the service and make a protected backup. As the service account, run the following using the real configuration path.

```sh
node service/cli.mjs reset-client-policy /absolute/private/config.json
```

Restart the writer. Verify an empty version list and the original upload settings. This command clears all version rules for the configured group and invalidates stale editors. Existing users, approvals, files and publication settings remain in place. An older service will ignore version rules. Clear them before a planned downgrade if they should remain disabled when returning to 0.19.

## Upgrade an approval service to 0.18

Back up the existing release, private configuration and database with the writer stopped. Keep the same namespace, membership and upload policy. Start the service before updating desktop clients. Confirm the session advertises `activityFeed: 1` on an approved device. The first start creates an insert trigger for publication timestamps and one small device coverage table. Older entries keep their original author and an unknown timestamp. The new tables can remain during a rollback. Keep the current database if writes or credential renewals have occurred since the backup.

Tell members that visible publications include the original uploader and the first known commit time. Only the current aggregate of local PDF availability is shared with permitted administrators. Older clients do not send coverage. Keep request logging disabled and secure historical backups.

The [Baidu read overlay](../deploy/openlist/README.md) is an independent opt-in. Use a fresh copy of the pinned upstream release with its matching frontend. Test the build on a single scoped mount before rolling it out. Keep the original executable and one active credential owner. Leave link and body preparation off until observing the actual shared memory limit. For rollback, remove the relay option before switching back to the stock executable.

## Optional device approvals on Baidu / OpenList (0.13)

Use an isolated test instance first. Existing 0.12 deployments work without a `membership` block. Back up the private configuration, database, key material and service code. Record current grant and manifest counts. Keep the same namespace, storage mount, private listener and restricted SSH account. Do not restore an old database over newer uploads. The restore command invalidates grants, applications and sponsor leases.

1. Use a dedicated administrator enrollment and enable the existing `autoRenewSponsor`, `memberUser` and `memberPort` settings. Activate **one** write-enabled device for that same administrator using a private invitation. Verify its device public key against the enrolled key. The invitation ID of this active device becomes `adminDevice`. The other devices belonging to the account will not receive owner privileges.
2. Add the following field to the private service configuration. Replace every placeholder. Generate a fresh UUID for the site and keep it stable. Use the numeric group ID as a string. Set `host` to a public IPv4 address and `origin` to a canonical HTTPS origin with a trusted certificate covering its DNS name or the same IP. Verify the Ed25519 SSH public key independently. Never include the private key. Set the file limit at or below 100 MiB.

```json
{
  "membership": {
    "siteId": "SITE_UUID",
    "groupId": "GROUP_ID",
    "adminDevice": "ACTIVATED_ADMIN_INVITATION_UUID",
    "origin": "https://join.example.org",
    "host": "PUBLIC_IPV4",
    "sshPort": 22,
    "hostKey": "ssh-ed25519 SERVER_PUBLIC_KEY"
  }
}
```

3. Validate configuration by exporting to a **new** file in a private directory using `node service/cli.mjs profile /absolute/private/config.json /absolute/private/PaperBridge-Server.paperbridge`. This checks configuration syntax only. Start the upgraded service on loopback. Upgrade the owner's plugin and verify the live owner role. Check access to one known attachment. A device with owner privileges can also export the same seven public fields in Tools → PaperBridge → 导出通用服务器设置….
4. Expose **only** two exact POST paths on an existing trusted TLS virtual host. The example uses the sample service port 28475. Replace it in the Host header and proxy destinations to match `port`. Keep management, enrollment, sessions, attachment content, OpenList and every other internal endpoint private. Disable request logging and caching on the approval paths, including upstream edge services. Reject browser origins. Preserve authorization, content type and body length. Limit request size and rate. Check the effective configuration and test it before reloading.

```nginx
# In http
limit_req_zone $binary_remote_addr zone=paperbridge_join:1m rate=30r/m;

# In the HTTPS server
location = /paperbridge/v1/apply {
    include /etc/nginx/snippets/paperbridge-join.conf;
    proxy_pass http://127.0.0.1:28475/v1/apply;
}
location = /paperbridge/v1/receipt {
    include /etc/nginx/snippets/paperbridge-join.conf;
    proxy_pass http://127.0.0.1:28475/v1/receipt;
}
location ^~ /paperbridge/ { return 404; }
```

```nginx
# /etc/nginx/snippets/paperbridge-join.conf
if ($request_method != POST) { return 405; }
if ($args != "") { return 400; }
if ($http_origin != "") { return 403; }
access_log off;
client_max_body_size 4k;
client_body_buffer_size 8k;
limit_req zone=paperbridge_join burst=8 nodelay;
limit_req_status 429;
proxy_cache off;
proxy_request_buffering on;
proxy_pass_request_headers off;
proxy_set_header X-PaperBridge-Source $remote_addr;
proxy_set_header Host 127.0.0.1:28475;
proxy_set_header Authorization $http_authorization;
proxy_set_header Content-Type $http_content_type;
proxy_set_header Origin $http_origin;
```

Always replace the source header at the trusted proxy. The service allows a burst of 30 requests per source and replenishes one slot every two seconds. Shared upstream addresses share that limit. It also caps total traffic and reserves one concurrent slot for management. On Nginx builds without the request limiter, omit the three directives beginning with `limit_req` and retain the source header and service limits.

See the Nginx [proxy module](https://nginx.org/en/docs/http/ngx_http_proxy_module.html) and [request limits](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html) for directive scope and inheritance.

5. Verify both public paths reject invalid requests and that management and session routes are unreachable from the public origin. Test apply, restart, withdrawal, rejection, approval with a downgraded role, read, write restrictions and revocation with a known member before sharing broadly. A receipt does not activate access until a device session over pinned SSH agrees. Explicitly withdraw superseded one-use invitations. Changing the server configuration alone does not invalidate them.
6. Have applicants send their numeric Zotero ID and 10-character device code through an existing trusted channel. Verify the person and their ID against the group roster. The code binds the decision to a specific request. Manual approval uses a private code. Identity-only OAuth is separate and applies only to returning accounts on an enabled site. Only the configured owner can approve or revoke administrator devices. All reviewers need their current group write permissions. No self-review is permitted. The dashboard lists applications and grants created through this flow. Legacy devices still use the operator CLI.
7. Pending requests expire after seven days. Encrypted contact fields are cleared at rejection, withdrawal, expiry or revocation. Old terminal records are pruned after 30 days on activity. Protect backups separately. The service caps pending requests and approved devices at 128 each per site and simultaneous pending requests per member at three. A full queue or a lost owner device needs operator attention. For owner recovery, withdraw the lost device, privately enroll and verify a replacement, and update the pinned device ID. For rollback, disable public routing first, withdraw newly issued grants if needed and preserve current attachment state before reverting code or configuration.

## Small-file packs in 0.15

Back up the configuration, key material, SQLite state and deployed code. Check that staging is empty and no operations are pending. Upgrade the private service before upgrading clients. Existing device approvals, per-item size limits and the current automatic upload policy remain in force. Check the authenticated session for the new capability. No new public listener is needed.

The low-memory writer accepts up to eight outstanding writes. The queue serializes staged payloads and cloud verification. Pack indexes live in the private database. Preserve that database with the storage objects. The current writer reserves new packs in the `pb2` format, with up to 128 reservations per directory. No cloud migration is required. Keep both `pb1` and `pb2` readers and audit tools after the first new reservation, including pending retries. Do not downgrade the writer to 0.15.0 or earlier once that has happened. Retain the latest state and any pending objects during recovery. If you need to halt future automatic uploads, set the group to manual using a current administrator account. A binary downgrade to a pre-pack service cannot read the new extents. See [pack format and recovery](../service/README.md#small-attachment-packs-015).

## Group upload policy in 0.14

Back up the service and database. Upgrade the server and daily clients while keeping the same namespace, OpenList mount and restricted access. Verify the previous upload paths and run the status command before switching. An older deployment may need an explicit `openlistMount`. A missing policy defaults to manual mode. Configure it in the member management panel. No additional public routes or changes to the shared settings file are needed.

Only live, write-enabled owner and administrator devices may save policy changes over the private management route. A stale revision requires a reload. The group and site identify the policy in SQLite. The service applies the upload size cap to manual and automatic PUTs and checks automatic generation and type at admission and again before commit. A mode change invalidates prior automatic intents. A provider write already underway may leave an unlisted candidate until reconciled. Review it before cleanup. Restoring from backup resets policy to manual and invalidates old grants.

Members retain explicit manual publication. Disabling automatic upload controls cooperative clients and does not revoke write access. Choose a read-only grant or revoke a device when write access must stop. The retries option concerns failed automatic uploads. Metadata waiting, download and explicit manual transfer paths retain their own retry behavior.

## Per-device update diagnostics

Back up the database and update the manifest service for 0.19.2. Keep normal device requests on their existing private route. If you filter headers, permit `X-PaperBridge-Update` on the session endpoint. See the [service guide](../service/README.md#device-update-reports-and-reminders-0192) for retention, supported devices and reminder limits. This migration leaves existing group minimums unchanged. Verify a disposable recipient before requesting any live rollout.

## Stable updates

Use the [Zotero update manifest format](https://www.zotero.org/support/dev/zotero_7_for_developers#updaterdf_updatesjson) and [GitHub latest release asset link](https://docs.github.com/en/repositories/releasing-projects-on-github/linking-to-releases). Keep the extension ID and the HTTPS feed URL stable. A fork needs its own ID, update source and release checks before distribution.

1. Update package, lockfile and plugin versions together. Review the [host upgrade checklist](supported-builds.md#audit-a-new-distribution) when Zotero opens a new major for plugin testing. Test the prior and new hosts before changing the compatibility range. Keep the feed bounds and package bounds identical. Run the [native checks](../tests/README.md) on the exact candidate.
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

## Device summaries in 0.16

Back up the private database, service and configuration. Stop writes and use an offline backup before replacing the service. Keep existing device bindings and policy. The service creates a single SQLite aggregate row per active device on first activity. Existing clients keep working. Install the new XPI to see the summary. The private management list only includes it on explicit request after live authorization. Only the owner can inspect legacy invitations, which remain operator-managed.

Inform members about these aggregates before onboarding them. Timestamps and counter deltas may reveal activity. Keep access logs off on application routes, keep provider logs private and restrict database backups. A revocation clears the current aggregate. Backups follow your own retention policy. The publication ledger still contains the immutable objects and operation bindings needed for authorization, verification and retries.

Online means activity in the prior five minutes as of the last refresh. The next index request acknowledges the previous local cursor. Progress counts processed publications including filtered records. It is independent of downloaded file count. Downloads measure complete service responses, including repeat deliveries. Uploads measure new commits and exclude replays. Both byte totals exclude packaging and transport overhead. A local write failure or offline client may be invisible to the service. Advisory totals are unsuitable for billing.

## Roll out automatic gap checks

Back up configuration, keys and the current ledger. Check for pending operations and staged files before restarting the service. Existing version rules, invitations, policies and size limits continue to apply. Check for `gapCheck` on the restricted session. See the [private endpoint](../service/README.md#missing-publications-0200). Clients connected to earlier services continue to use normal add events and manual publishing.

Confirm the group’s current upload mode and tell members that enabling the new client with an existing automatic policy can enqueue eligible originals dating back to the start of that mode. Sync the group on an authorized manager's computer, compare the 未上传 list with an attachment created on a separate test device and verify that a completed upload clears the row. Compare the receiver's hash. Never reassign a deleted attachment's record to a new version. To pause automated recovery on one device, pause automatic transfers. Switching the group to manual affects all automatic uploads and invalidates the prior generation.
