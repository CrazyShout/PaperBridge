# PaperBridge changes

## 0.22.0 · Account recovery and member roles

- Keep approvals for one Zotero account within one group. Reinstalling or using a second computer can reuse that decision after identity-only OAuth and a fresh group check. Existing installations keep their credentials.
- Recover from an older pending request without resubmitting it. Keep admin privileges on explicitly approved devices.
- Let the pinned owner change an approved member's role from device details. Management is granted to the selected device. Returning to member or reader revokes that account's management rights in this group. Existing devices keep their credentials.
- Allow the pinned owner to confirm administrator rights on a recovered device using a short-lived code. The owner device stays pinned.
- Handle a Windows setup race where the key generator finished before the plugin closed its input stream. A failed command or invalid public key still stops enrollment.
- Show how devices joined. Administrators can retire one device or revoke all access for the account. A normal upgrade does not require a new login.
- Enable the feature only with a private OAuth application file. The previous application, invitation and SSH routes remain available. See the [operator guide](docs/operations.md#account-recovery-in-0220).

## 0.21.1 · Zotero 11 compatibility

- Restore existing installations disabled after updating Zotero to 11. The same XPI works on macOS and Windows x64. Keep the current profile, group approval and pending work.
- Allow compatible stable updates from 10.0.11 through 11.x. Check the actual storage, library, reader, file, account and window interfaces at startup. Clearly distinguish a tested build from one passing local checks.
- If a required interface is missing, leave transfer hooks off and offer diagnostics and update controls. Warn about an out-of-range host update when the desktop updater reports it.
- Handle reader-only windows in Zotero 11. Use the new script loader for the bundled entry point and asynchronous login storage for optional direct providers.
- No server migration, new permission or minimum client rule is required.

## 0.21.0 · One group total for paper progress

- Use a server count of distinct live papers with a published PDF. A new publication updates the group even when a device is offline.
- Show recognized entries and local PDF availability separately. Move historical attachment confirmations into device details. Label missing, outdated and incompatible reports.
- Recheck aggregate progress after Zotero sync and file transfers. Keep existing approvals, download privacy and optional upgrade policy.
- Bound and share metadata refreshes. Preserve the previous snapshot on pressure or upstream failure. Older services keep the per-device display until upgraded.

## 0.20.1 · Clearer transfer and member views

- View pending attachments by filename and key in the toolbar. Expand diagnostics for timings and technical details.
- Follow a missing publication from the transfer panel to the administrator list. Compare attachment creators and publishers in the corresponding views.
- Show one row per device on wide windows. Move contact details and troubleshooting information into the expandable section. Keep local PDF progress visible.
- Support light and dark themes, narrow windows and keyboard navigation. This optional desktop release keeps existing grants, storage, update preferences and group rules. The 0.20.0 service needs no redeployment.

## 0.20.0 · Recover missed uploads

- Recheck eligible local originals on the creator’s desktop after startup, data sync and resume, with periodic background checks. Preserve queued downloads, explicit cancellations, prior publications and attachment identity.
- Add 未上传 to member management. Authorized administrators can see each missing attachment, its Zotero creator and the time it was added, then select it in the library.
- Bound comparison traffic and memory. Verify current permission, policy, creator and version again before committing an automatic repair. Use the existing retry and upload limits.
- This update is optional. Upgrade the service and the desktop holding the original. Existing group settings and device grants stay in place.

## 0.19.2 · Startup update checks and device reminders

- Check the public stable feed once per local day after startup. Use Zotero’s update preferences and installer, with compatibility and package verification.
- Show the latest reported automatic update setting, check time and a short result or failure reason in authorized device details.
- Let administrators remind one eligible older device without setting a minimum version. Provide a copyable message for clients that cannot receive an in-app notice.
- This release is optional. Existing bindings and group policy remain in place. Upgrade the service for device reports and reminders.

## 0.19.1 · Clearer device summaries

- Show directory status separately from local PDF coverage and completed transfers. Keep the exact publication count and check time inside device details.
- Show recent activity, version and transfer failures at a glance. Preserve each device’s expanded state across refreshes and show the reported version of legacy invitation devices.
- Move revocation inside device details, with the same confirmation and role checks. Keep the control hidden for the owner's own device.
- This optional desktop patch works with the 0.19.0 service. Existing approvals, group rules and automatic update preferences stay in place.

## 0.19.0 · Per-release upgrade requirements

- Give the primary administrator a version selector, an impact estimate and an individual optional, reminder or required setting for each release. New releases are optional by default.
- Offer a checked one-click update on supported Zotero desktops. Closing the prompt preserves local access and pending work. Cloud access requires a compatible version once a requirement takes effect.
- Keep group approvals, upload settings and Zotero update preferences unchanged. Administrators can see the last reported version for each device.
- Start with an empty rule set. Update devices running 0.18.0 or older once through ordinary plugin updates before relying on the new dialog.

## 0.18.0 · Upload history, device progress and faster reads

- Show authorized members who first published a visible attachment, its local title and its recorded publication time. Keep unknown times explicit.
- Show administrators a progress ring for distinct papers with a local PDF on each device. Separate plugin downloads from pre-existing copies. Report counts only.
- Prioritize foreground reads, bound provider and membership retries, and resume verified partial transfers. Adapt Windows connections to observed demand.
- Share a bounded queue across up to eight reads. Reclaim idle cache space and pause speculative work under memory pressure.
- Add an optional exact-path PDF lookup for a scoped, signed OpenList v4.2.9 proxy. Keep existing uploads, download verification and default installations compatible.
- Existing approvals, user libraries and group policies survive the upgrade. Upgrade the service for history and progress, then update the desktop plugin.

## 0.17.0 · Group selection and faster startup

- Match local Zotero memberships to private team profiles or opt-in group description markers. Verify the selected group again before submitting a request.
- Check new applications after a short randomized delay, then reduce the polling rate. Failed requests back off and honor server retry hints.
- Start the pinned connection earlier, let foreground reads take priority over the next index page, share concurrent opens of one attachment and use native SHA-256 verification when available.
- Keep the 0.16 service, transfer limits and existing grants. No central group directory or extra server process is needed.

## 0.16.1 · Simpler setup

- Export a single team installer from the owner device. The public package stays unconfigured.
- Suggest local contact details, default to a member grant and require review before submission.
- Copy the verification message in one click. Match a pasted message to the group, account and device before a separate administrator confirmation.
- Show pending approvals from the toolbar. Group infrequent recovery commands under More.

## 0.16.0 · Private device summaries

- Show recent activity, confirmed index progress, upload and download totals and the latest transfer outcome in the authorized device list. The server verifies each manager and filters the response by role.
- Store one aggregate per active device with fixed failure categories. Revoking a grant clears its aggregate. No per-file download history or additional background process.
- Count new attachments once on commit, including packed files. Count completed server responses for downloads. Confirm the saved feed cursor on the next index request.
- Upgrade the private service first. Keep the existing database, device grants, server profile and group policy. Older clients continue working and totals start after the service upgrade.

## 0.15.1 · Faster small-file uploads

- Wake automatic metadata waits after Zotero finishes syncing. Keep transport backoff, retry policy and per-item checks intact.
- Overlap independent Zotero lookups for packs under the existing concurrency cap. Keep fresh checks before storage and before publication.
- Place new packs in shared, bounded directories. Existing packs and interrupted operations retain their original locations. Upgrade the service and audit tools before writing the new layout. A 0.15.0 service cannot read `pb2` references.

## 0.15.0 · Small-file packs and member management

- Automatically combine 2–8 eligible new attachments from one device and one group. Keep independent manifests, SHA-256 checks, per-item authorization and on-demand reads. Preserve individual uploads on older deployments.
- Bound each payload to 2 MiB and keep packed and single writes in the same serial queue. Verify the cloud copy and all entries before one atomic publication. Retry interrupted requests with the original operation IDs.
- Align approval controls, separate device details from role decisions and adapt the administrator panel to narrow windows.
- Upgrade the service first. Once packed objects exist, keep a pack-aware service and audit tools for reads and recovery.

## 0.14.0 · Automatic uploads and group policy

- Journal new local group attachments on creation and wait for Zotero metadata sync. Keep historical files, other libraries and received copies out of automatic discovery.
- Group administrators choose manual publication, automatic PDF upload or all supported formats, along with an upload cap and retry preference. Existing groups default to manual until enabled.
- Check the current policy on the service before admission and publication. Preserve on-demand reading, manual publication and immutable versions.

## 0.13.0 · Device approvals

- Import a shared Baidu / OpenList server profile, request a role and check or withdraw the application in Zotero. Preserve the one-device invitation path for existing users.
- Verify pending requests and review, reject or revoke devices inside Zotero. Only a pinned owner device can manage administrators and export the group settings.
- Bind approvals to individual device keys, verify a live session before attachment takeover, and show the granted role. The desktop and private service both require the upgrade for this workflow.

## 0.12.1 · Native updates and compatibility

- Install the same XPI in a supported macOS or Windows Zotero 10.0.11 profile. This release includes the 0.12.0 daily-profile changes below.
- Use Zotero's native updates, with a versioned release link and a SHA-256 digest. Check for available updates and see the current automatic update policy from Tools → PaperBridge.
- Warn when Zotero reports a pending host update outside the audited build list. Newer host versions require review before support can be declared.
- Install over an activated 0.12.0 XPI once. Keep the same profile, device grant and attachment cache. Do not copy credentials between machines.

## 0.12.0 · Existing desktop profiles (local pilot)

- Install one XPI on macOS and Windows and import a single-device invitation from Tools. The plugin manages its own restricted OpenSSH connection.
- Match the current account and group before redirecting attachment transfers. Preserve the native settings, other libraries, and existing add-on wrappers.
- Add single-file HTML snapshots and PNG, JPEG, GIF and WebP, including images embedded in notes. Legacy index clients receive PDF records only.
- Keep existing PDF object paths. Operators may explicitly allow a closed-membership group by ID. Open membership remains unsupported.

## 0.11.1 · First public release

- Install a dedicated macOS or Windows Zotero profile and import a one-use device invitation. Existing profiles retain their configured launchers.
- Operators set the SSH account, host, host key, ports, group, namespace and storage mount in private files. Installation bundles contain no deployment credentials or hosted service.
- Share stored PDFs through the original attachment, with manual publishing by default, incremental index updates and verified downloads on demand.
- Keep native Zotero annotations, verify the original PDF on reopen and use a new attachment for revisions.
- Optional server features include a bounded read cache, large-file queueing and renewal of sponsored device access.

See the [setup guide](docs/installation.md), [operator guide](service/README.md) and [verification scope](docs/validation.md).
