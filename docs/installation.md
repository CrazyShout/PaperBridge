# Install in an existing Zotero library

Use a [supported desktop build](supported-builds.md) on macOS or Windows 11 x64. Windows requires the OpenSSH Client optional feature. Install only a verified XPI from a trusted administrator. Members need their usual Zotero login and a private one-use invitation for each computer. The [operator](../service/README.md) runs the compatible service.

1. Join the group. Sign in to the usual Zotero profile and sync data until the group appears. Wait for the current sync to finish.
2. Open Tools → Plugins → gear → Install Plugin From File… and choose the unextracted [PaperBridge 0.12.1 XPI](https://github.com/CrazyShout/PaperBridge/releases/download/v0.12.1/PaperBridge-0.12.1.xpi). Both platforms use the same XPI.
3. In the library window open Tools → PaperBridge → 导入群组邀请… and choose the private `.paperbridge` file. Confirm the recipient ID, group, access and trusted sender. Invitations expire within 24 hours and are bound to one device after redemption. Discard the file after activation.
4. Use 检查服务连接 to check service access. Start Zotero normally next time. Keep your existing global sync preferences. The plugin intercepts native file transfer for the invited group while active. Other groups and the personal library retain their previous behavior.
5. Expand a paper and double-click its original attachment to fetch it. To share, add a stored attachment, finish Zotero data sync, select the attachment or a note with embedded images and choose 发布所选附件…. Verify the success message. For a revision, attach a new file.

PDF, single-file HTML and PNG/JPEG/GIF/WebP images are supported. Keep originals of multi-file snapshots and other formats, since this group’s native file transfer is suspended while the plugin is active. Linked URLs and files are excluded. One invited group per profile. Keep backups and finish pending work before disabling or removing PaperBridge. Without the plugin, Zotero resumes its standard behavior according to the existing preferences.

An older isolated setup continues to use its original launcher. For migration, first finish existing transfers and exit the launcher, then ask for a new invitation. Never copy profiles or device keys. See [security](../SECURITY.md) for device access and revocation.

## Updates

For an activated 0.12.0 daily profile, finish pending work, install the new XPI over the existing add-on once and verify the service connection. Keep the profile and existing binding. The earlier placeholder feed cannot deliver this first upgrade.

Starting with 0.12.1, Zotero can periodically install compatible stable versions using the GitHub release manifest and its SHA-256 digest. This follows the native per-plugin policy. Use Tools → PaperBridge → 检查更新与兼容性… for a read-only check. To apply an update immediately use the PaperBridge details in Tools → Plugins. A network error leaves the version unconfirmed. If necessary install the [reviewed release](https://github.com/CrazyShout/PaperBridge/releases/latest) manually.

The plugin checks the running host version, platform and BuildID before attaching to libraries. An active daily binding also listens for downloaded or staged host updates. It can warn about unreviewed builds before restart, but external upgrades and disabled add-ons cannot provide that notification. If the menu disappears, pause shared edits and review the original native sync settings. Check [compatibility](supported-builds.md) before updating Zotero.
