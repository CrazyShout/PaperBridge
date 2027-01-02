# Security and private reports

This development build is intended for private or explicitly configured closed-membership groups with a trusted host operator. The plugin uses privileged Zotero interfaces. Verify the package and check the [tested hosts and compatibility limits](docs/supported-builds.md). Back up the profile and use a private operating-system account. From 0.12 onward the plugin supports the current Zotero profile. While active, it suspends native file transfers only in the one bound group. Unsupported file types in that group stay local. Disabling or uninstalling restores the original behavior, including any existing native upload settings.

## Per-release requirements

Treat version strings as self-reported compatibility data. They grant no authority and provide no proof of binary identity. A group can select a stable version, but cannot specify an update host or executable. On supported builds, the upgrade button checks the tagged GitHub feed, exact link, version, host compatibility and SHA-256. Zotero verifies the downloaded bytes. The installer also checks the extension identity and update channel. The feed and package share a release origin. Protect the release account and review published assets.

A required update pauses the bound group’s cloud access for older devices. It leaves local access, other libraries and normal update preferences intact. Operators should keep a working owner installation and a protected backup. See [recovery](docs/operations.md).

## Automatic publication (0.14)

Before adding material, check which group is selected. An administrator may enable automatic upload of new stored files in that group for every writable device. The owner and administrators can change this policy. A shared profile cannot grant permission. The policy does not remove the ability to submit a manual upload. A read-only or revoked device cannot publish. Unlisted cloud candidates may remain after an interrupted publication.

## Account recovery (0.22.0)

When an operator enables [account recovery](docs/operations.md#account-recovery-in-0220), the initial manual review authorizes ordinary attachment access for the verified Zotero account in this specific group. Review existing grants before enabling it. Separate device credentials remain mandatory. Browser verification uses [Zotero OAuth 1.0a with identity=1](https://www.zotero.org/support/dev/web_api/v3/oauth). Identity recovery never reads desktop sync credentials or requests access to the personal library. Configure a dedicated application. Only the relay holds its secret. Do not submit the client secret, callback URL with parameters, verifier, receipt or browser history in support reports.

The browser callback is restricted to a short-lived IPv4 loopback listener. The relay associates each one-use exchange with the site, group, sponsor, Zotero account, request, public key, bearer digest, receipt digest, role and grant revision. It obtains the user ID directly from Zotero, checks current group membership, and rechecks the grant and version policy at commit. A persisted device requires a pinned SSH connection and matching session. The feature trusts the host, the physical browser and the user's control of the Zotero account. Only initiate recovery from the device being added.

Remove one device to invalidate its credentials while allowing the holder of the Zotero account to return. Revoke the entire account to stop re-entry, including after loss of a device with an active browser session. A recovered device never inherits management powers. Account grants retain an encrypted copy of the approved contact until account revocation, even when no device remains. Backups may contain earlier state.

## Role changes

Only the pinned owner may edit existing member roles on the private management route. Administrator elevation applies to one verified device and cannot transfer owner rights. A downgrade to member or reader removes that account's management privileges for this group. The service checks device bindings and role revisions inside the database transaction. Increased access requires fresh group permission checks. Reducing access cannot delete local copies or undo completed publications.

## Device approvals (0.13)

Treat the group settings file as trusted routing information. Verify its source before submitting contact information. It contains a public host key and address, no grant. Never publish real settings. The local role receipt is informational. Only server-side grants enable actions. A declared email, name or numeric member ID is insufficient proof of identity. Verify the applicant through a known channel, including their actual Zotero ID and the code displayed on the requesting device. The service checks the roster and permissions using the sponsor credential. Keep operator access, profiles and backups private. Revocation stops future access and cannot erase downloaded copies. See the [operator runbook](docs/operations.md).

## Single-device invitations

An unclaimed `.paperbridge` file is a bearer credential. Its recipient can see the destination address, ports and restricted username. Never attach an invitation or a filled-in configuration to a public report. It carries a temporary SSH key, a one-time code and the host key to trust. Deliver it confidentially over an authenticated channel and verify the sender. A substituted file can select a different host. A person who obtains the file first can enroll a device. This flow has no independent OAuth proof of the recipient's identity. The desktop checks its signed-in Zotero user ID. The server checks the named member and group policy using the enrolled sponsor. Restrict deployments to trusted groups and trusted local user accounts.

Protect the profile and its device key and bearer. They are local files, not hardware-bound secrets. A copied profile can impersonate that device. Restrict the dedicated SSH account to the one loopback listener, deny shells and all other forwarding, and test the effective server configuration. The numeric HTTP Host is a routing check. Access requires the service credential. A malicious local process is outside the trust model.

Revoke a misplaced invitation or device with `withdraw`. Preserve only its ID for revocation. This prevents subsequent authenticated requests, but cannot retract bytes already delivered or necessarily stop an in-progress stream. Read admission can cache group checks for up to 60 seconds. The server rechecks authorization before delivering cloud content and committing a new file. A restored backup disables all invitations and devices. See [operator setup](service/README.md#member-invitations).

## Plugin updates

The public XPI trusts the publisher of the GitHub release channel. Zotero requests a fixed HTTPS URL without a group or account ID in the URL. GitHub can observe normal network request metadata. The XPI digest checks package integrity against the published manifest. It cannot establish independent publisher identity if the release account is compromised. Protect release permissions, review the exact artifact, and use the native plugin settings to control automatic updates. Device and storage credentials stay out of these assets.

From 0.19.2, a once-per-local-day startup check supplements Zotero’s normal schedule. It requests the fixed public feed without credentials, validates its size, version, URL, digest and host constraints, then lets Zotero verify the replacement. The global update preference can disable this request. A per-add-on opt-out disables automatic installation. A group can suggest a release. It cannot supply the asset, change a preference, or silently install an arbitrary package.

The membership service keeps the latest device update summary and the latest reminder for that device. It validates a small allowlist of outcomes and timestamps. No raw exception, filesystem path, reading event or network trace belongs in these fields. The check time comes from the device clock. A reported version or setting conveys no privilege. The existing administrative scope applies to these fields.

## Sponsored renewal and temporary files

An operator can authorize periodic revalidation of an existing dedicated administrator enrollment. Successful checks extend only the sponsorship used by invitation devices. The original API key remains subject to Zotero revocation. No invitation device can trigger a renewal over HTTP. Backup restoration clears sponsorship and disables prior devices. A stolen device still needs explicit withdrawal. Unlinked temporary files can occupy disk and OS page cache until eviction. Use private storage and protect the host. Do not rely on removing a cloud object to revoke access to an already verified copy.

## Direct OneDrive pilot

Use only a private, verified per-attachment pin file. Membership of the cloud folder is independent of the Zotero group. Revoke both grants. The delegated Microsoft permission can cover files outside that folder. The login manager holds the refresh credential for one profile. A compromised profile or a malicious extension could use that authority. Treat device codes, invitations, signed URLs and application storage as confidential. Check that you trust the application registration before granting consent. See [direct pilot boundaries](docs/onedrive.md).

## Service trust boundaries

- The desktop stores its bearer in a local profile file. It is a secret. The service holds encrypted upstream keys and the decryption key on the same trusted host. Protect the operating-system account, disk and backups. Anyone who can read both the key file and database may recover those dedicated keys.
- The service and OpenList see unencrypted attachment content. The storage provider sees content and object identifiers. The design does not provide end-to-end encryption or digital signatures for shared files. SHA-256 checks content against the trusted manifest.
- Official data sync carries bibliographic data, annotations and notes. Review any full-text sync settings before using sensitive material. Consult [Zotero sync documentation](https://www.zotero.org/support/sync). Use only files the group is permitted to share.
- A public provider authorization or renewal service may process a provider refresh token. Review the configured driver and consent to that trust relationship separately. Use only one owner for rotating credentials.
- Keep both servers on loopback. Use SSH or another independently secured transport to the trusted host. A local malicious process or a substitute loopback listener is outside the protection of plain HTTP. Never expose OpenList management ports or the manifest listener to the public internet.
- Revocation limits future authorized transfers. It cannot erase cached, exported, staged or backed-up copies. A host loss requires a separate recovery plan. The desktop guards apply only while enabled on a supported build. They cannot stop external software from modifying files.
- Provider access logs may contain signed proxy URLs. Keep logs private and short-lived. Share only redacted counts, error categories and reproduction steps.

## Reporting

Use a private channel to the operator or maintainer. Include the PaperBridge version, platform, Zotero version and BuildID, the affected operation, expected result and a minimal reproduction using synthetic files. Exclude personal names, group IDs, paths, bearer tokens, keys, authorization pages, signed links, databases and attachment content. If an upstream key may have leaked, revoke it in the appropriate account, stop affected grants and check access history. See [recovery](docs/operations.md).

Do not post sensitive material to a public issue. An independently verified security review and authenticated production rollout are still pending.

## Paper progress

The server derives one common denominator from the group publication catalog and Zotero item versions. It persists only a group total, the checked cursor/version and time, and group-level attachment-to-parent metadata. These tables contain no reader or device identifier. They are private library metadata and must stay out of the public source and release files. A group-wide item lookup can contain sensitive fields, which are discarded after parsing.

An approved device reports its three aggregate counts through the existing authenticated feed. Each update replaces the previous counts. The panel does not solicit attachment identifiers for coverage, per-paper download history or reading activity. Avoid request-path, payload and header logging. A transfer necessarily references an attachment while in progress. Upload provenance and the separate missing-publication check have different roles. Treat all aggregate reports as advisory.

## Attachment comparison

A managed desktop can submit a bounded set of attachment keys over its existing authenticated connection. Disable request-body logging. The service looks up missing records via the enrolled Zotero authority and requires live, writable membership. Administrator responses may include the Zotero creator ID, display name or username and date added. The desktop displays titles and filenames from its group library. Treat exported screenshots as group data. No per-device reading list or durable missing-file inventory is introduced.

Automatic repair requires an eligible local original and matching creator, current mode, record identity and version. A missing original needs the holder's help. Existing publication rights also permit manual uploads. Use a read-only role or revoke access when a member must lose write permission.
