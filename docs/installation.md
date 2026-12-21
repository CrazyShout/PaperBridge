# Desktop setup

Use a dedicated profile for each account. For a first trial, use synthetic PDFs and one private group. The service must already be running with a group administrator enrolled for invitations. See [service setup](../service/README.md), [supported builds](supported-builds.md) and [Windows setup](windows-p4.md). Keep upstream keys and OpenList secrets on the trusted host.

## Member invitation

Download the ZIP for your operating system from [Releases](https://github.com/CrazyShout/PaperBridge/releases/latest). Join the private Zotero group first. Obtain a fresh `.paperbridge` invitation directly from its administrator for each device. Use a verified desktop ZIP. The standalone XPI does not include setup or the connection manager.

1. On macOS run `Setup-PaperBridge.command` with Python 3.9+, OpenSSH and a [supported signed Zotero app](../deploy/macos/Setup.md). On Windows 11 x64 run `Setup-PaperBridge.cmd` with the Windows OpenSSH client. The Windows wizard obtains and verifies the pinned Zotero application.
2. Select the file, confirm your numeric user ID, group and grant. Accept manual publication by default. Only enter `AUTO` to publish existing and new eligible PDFs automatically. Confirm with `Y` and remove the redeemed file.
3. Sign in to that account under Zotero sync settings. Leave group file sync disabled. Sync group data. PaperBridge waits for sign-in and checks the user ID before enabling the reader hooks. Check the Tools menu. If necessary reopen this profile through its launcher.
4. Keep the launcher window open. The generated Start-PaperBridge script in the new PaperBridge-Member directory manages the connection for the lifetime of this instance. No SSH commands, cloud client or Zotero API key are needed from members.

Use a newly issued invitation that includes the restricted forwarding username. Existing installations keep using their original launcher. Invitations can be claimed once within 24 hours or until sponsor expiry, whichever is earlier. See [security](../SECURITY.md) for what they authorize. Contact the operator about a failed activation before reissuing. Preserve unfinished work. The pilot permits files up to 100 MiB inclusive. Contact Yunjiang XU with the size and use case for larger PDFs.

## Legacy guided setup with session JSON

First have the operator provision a private local forward for the member. Use a separate restricted SSH identity for each member and never share the server administration account. The installer cannot create an SSH account. If the operator uses matching local and remote ports, the new member file supplies the correct port automatically. Existing files without a port still use 28475. An explicit local override is available for different mappings. The setup verifies the returned account and, when supplied, the storage namespace before it creates a profile.

Verify and extract the desktop ZIP for your platform. Choose the member session file when prompted, select one group by number if necessary, and confirm the installation. The wizard starts in manual publish mode. Enter `AUTO` only to include all eligible resident PDFs in that group. Sign in and restart the isolated profile as described in step 6 below. Existing users should keep their original launcher.

- On macOS run `Setup-PaperBridge.command`. See the [macOS package guide](../deploy/macos/Setup.md). The wizard requires Python 3.9+ and a supported signed Zotero app.
- On Windows run `Setup-PaperBridge.cmd`. See the [Windows guide](windows-p4.md). The installer verifies the pinned vendor archive and executable.

The following advanced path supports multiple groups.

## macOS

1. Check the official Zotero build and the distribution checksum. Do not replace a regular Zotero installation or change its data directory. Build from the [project root](../README.md) or place the verified XPI in `dist/`.
2. Place the member's service session in a private directory outside the checkout. On Unix use mode `0700` on the directory and `0600` on the session file. It must be a regular file owned by the current user.
3. If the service is remote, arrange an authenticated local forward. Replace `my-service-host` with the intended SSH destination. Keep the connection open. An existing host alias can provide its own jump host configuration.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:28475:127.0.0.1:28475 my-service-host
```

4. From the checkout or exported source directory, create a fresh profile. Replace the group identifier and session file with actual private values.

```sh
python3 -B scripts/provision_profile.py \
  --root "$HOME/PaperBridge-Test" \
  --session-file "$HOME/.paperbridge/session-member.json" \
  --group GROUP_ID --manual-upload
```

The provisioner checks the loopback service identity, group, permissions and size limit, then creates a profile, a separate data directory and an isolation marker. It refuses nonempty roots. Use `--xpi /absolute/path/to/file.xpi` for an external verified package. Repeat `--group` for each intended group. Omit `--manual-upload` only if members understand that all eligible resident PDFs in the selected groups may enter the queue. Read-only enrollments do not enable automatic publication.

5. Start only this profile. Use the exact profile path printed by the provisioner, including when a home folder has aliases.

```sh
/Applications/Zotero.app/Contents/MacOS/zotero -no-remote -profile "$HOME/PaperBridge-Test/profile"
```

6. Sign in with the matching account, confirm group file sync remains disabled, sync official data, quit this instance and reopen it. During the initial signed-out start, the plugin cannot verify the account and remains inactive. After signing in, use **工具 → PaperBridge → 检查服务连接**. Confirm the selected groups, publish mode and session lifetime. A missing menu means protection is unavailable. Check the account, marker, add-on status and exact build before editing shared files.

## Daily use

Native group file transfer is disabled for the entire profile. Use a separate profile if another group needs official file storage. Bibliographic data, notes and annotations continue through Zotero sync. The add-on manages imported PDFs in selected private groups, including PDFs saved as stored URL attachments. Linked files, linked URLs, snapshots and personal files are outside its PDF workflow.

Publish a new stored PDF after its Zotero item has synced. Other members sync metadata and open that same attachment. A local cache hit requires a matching digest. Title or parent changes after publication do not create a new object. A different PDF needs a new attachment. Export annotated copies to separate paths.

Normal retries leave cancelled and conflict tasks alone. A manual publish or a requested download can be retried even in manual mode. Invited devices follow the operator’s sponsor renewal. Legacy session users can use **更新服务会话** for a direct renewal. Changing endpoint or groups requires a verified connection and a profile restart. A different namespace requires a different profile. See [operations](operations.md) before changing a working deployment.

Disabling or uninstalling stops runtime guards. It retains files, tasks and profile preferences. Re-enabling official group file transfer is a separate migration decision.
