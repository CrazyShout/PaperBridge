# Install in an existing Zotero library

## Account recovery in 0.22.0

An existing installation keeps its binding. For a fresh profile on a service that has [enabled recovery](operations.md#account-recovery-in-0220), sign in to Zotero, sync the group and use the team XPI or import the group's shared settings. Choose **用 Zotero 账号恢复** and confirm the same account in the browser on that computer. Do not share the link or grant personal library access. The same button can finish a previously submitted member or reader request. Check the connection and open a known file. A new device gets separate credentials and no automatic administrative privileges.

For the first approval choose **首次加入，填写申请**. This remains available if recovery is disabled. Never copy a profile to prove identity.

## Manage existing members

Only the pinned PaperBridge owner can edit roles. Open Tools → PaperBridge → 成员管理 → 已授权 → 详情, verify the name, Zotero account and device number, choose 成员角色 and click 保存角色. Confirm the scope. Administrator access applies to the selected, connected device. Switching to member or reader removes management on all devices for that account and sets the corresponding attachment access for this group. The member can use 检查服务连接 to see the change immediately. Zotero group settings are unchanged.

## Recover after a Zotero 11 upgrade

Use Tools → Plugins in Zotero, even if the PaperBridge menu is missing. Check for updates or use the gear menu → Install Plugin From File… to install the [0.22.0 XPI](https://github.com/CrazyShout/PaperBridge/releases/download/v0.22.0/PaperBridge-0.22.0.xpi) over the old copy. Leave it zipped. Keep the original profile and binding. Enable the plugin if you previously switched it off yourself. Restart, choose Tools → PaperBridge → 检查服务连接 and open a published PDF. An already authorized device needs no new request.

The same XPI has been tested on macOS and Windows 11 x64 with Zotero 10.0.11, 11.0 and 11.0.1. The compatibility fix works with the previous service. Upgrade the service for account recovery and role editing.

### Group paper totals in 0.21.0

Install the service update first for a shared denominator. An older server still supports per-device counts. The administrator panel labels that fallback. Existing member devices can continue using their current approvals and aggregate reports. The release has no mandatory upgrade rule by default.

Open 成员管理… → 已授权. Compare 条目同步 (recognized papers) with 本地 PDF (at least one available copy). Both use the same server count. The ring measures current availability, including originals. The smaller download figure counts copies received via the plugin. Expand 详情 for the historical attachment cursor. Sync Zotero on the affected device before choosing 更多操作 → 检查附件索引更新.

### Transfer and membership views in 0.20.1

This optional desktop update works with the 0.20.0 service. Install it in place on macOS or Windows. Keep the existing device approval and upload policy.

Click PaperBridge in the toolbar to inspect the local queue. Expand 查看诊断信息 for timings. The Tools menu also opens detailed status. For a missing publication, an authorized manager can follow 查看未上传 to find the original creator. Publication history shows the person who published each attachment. Members can only access views permitted by their role.

Compare devices in the aligned columns on a wide window. On smaller windows each metric has its own label. Expand 详情 for contact and troubleshooting details or 统计口径与隐私 for counting rules.

### Missing uploads in 0.20.0

Upgrade the managed service first. Install over the existing extension and sync Zotero on the computer that has the original. With automatic uploads enabled and transfers running, PaperBridge rechecks eligible stored attachments that the current user added since the current mode began. An unfinished download stays a download. Keep the creating device online during repair.

An authorized administrator can sync Zotero and open Tools → PaperBridge → 成员管理… → 未上传. Check the attachment key and creator, select 定位附件 and refresh after publication. The list covers supported active attachments already synchronized to this desktop. It compares publication records and does not verify provider objects. Recover any missing local originals before trying a manual publication.

### Startup checks and device reminders in 0.19.2

PaperBridge checks the stable GitHub feed about five seconds after the main window is ready, at most once per local calendar day per profile. Zotero's own timer and manual checks are independent. A global update opt-out skips the startup request. A plugin-specific opt-out permits a check without an automatic installation. Eligible idle clients use Zotero to install the verified compatible package. Existing approvals and user preferences survive the upgrade.

With service 0.19.2, open 成员管理… → 已授权 → 详情 to view the latest reported automatic update setting, check time and short failure reason. Select 发送更新提醒 to suggest your published build to an older managed device. A connection on 0.19.0 or newer can carry the optional reminder. Use 复制提醒 to copy text for a device with an unknown version. The clipboard action sends nothing.

### Device summaries in 0.19.1

On macOS and Windows, open Tools → PaperBridge → 成员管理… → 已授权. Each device shows its most recent connection, reported plugin version, directory status (目录同步), local PDF coverage (本地文献) and transfer totals. A caught-up directory can coexist with zero local downloads. Click 详情 for the acknowledged publication count, last directory check and device ID. For devices you manage, the revoke action is inside that section and requires confirmation. Opening or closing details uses the current snapshot. Use 刷新 to request new data.

The directory and PDF summaries remain available with the 0.19.0 service.

### Group upgrade prompts in 0.19.0

Update the service first. All releases start optional. Only the group owner can set a reminder or a mandatory version in Tools → PaperBridge → 成员管理… → 版本要求. The owner should first install the published version and verify that devices can reach GitHub. A mandatory version can take effect now or in 24 hours, 3 days or 7 days. Later optional patches leave the prior minimum in place.

Devices on 0.18.0 or earlier need one ordinary plugin update to gain the prompt. Before enforcement, ask those members to install a compatible XPI over the current plugin. Existing approvals remain valid. If enforcement is already active, these devices may show only a generic transfer error.

When prompted, select 立即升级. Zotero checks and installs the required package. You can return to Zotero to work with local files. Group cloud operations resume after the updated plugin connects or the requirement is lifted. A failed download can be retried or replaced with a verified manual installation. Your normal Zotero update preference still applies.

### Activity in 0.18.0

Install the service update first. Existing devices retain their binding. With an approved session, open Tools → PaperBridge → 群组上传记录… for the uploader, first publication time, attachment and a shortcut to the local record. An older upload may have no recorded time. Members cannot see download histories.

Administrators can open 成员管理… → 已授权 to see current PDF availability per device. Each indexed paper with at least one matching local PDF counts once. A separate count shows papers retrieved by this plugin since the update and still on that device. Devices send totals with routine index checks. An unknown count stays pending until the device reports. The report does not say which papers a member read.

### Team installer from 0.16.1

The owner can export a private team XPI from Tools → PaperBridge → 导出组内安装包…. After joining the Zotero group, install that single file. Check the group, service address and editable contact fields. Submit the request and privately send the copied message to the administrator. The administrator checks the sender, pastes the message into the approval panel and confirms the role. Members connect automatically after approval. Services without account recovery require one approval per device.

The team XPI contains the server address and public host key. Keep it inside the group. The public build has no deployment data and retains manual import. Once bound, upgrades use the existing local binding. If the public build replaces a team installer before an application starts, import the shared profile or install a fresh team package.

### Private group catalogs

0.17 matches locally synced memberships by numeric group ID. It skips personal, archived and missing libraries. A single team match opens the application form. Multiple matches show a picker with the group name, ID and origin. The standard owner export still produces a single-group XPI. Each Zotero profile binds to one group at a time. Existing devices keep their binding.

A group owner can add the literal marker `[PaperBridge]` to the group description. Keep server details out of this potentially public field. The generic installer treats the marker as a hint and asks for a private profile. It never follows a URL from the description or transmits the local membership list. Selecting a different group's settings stops the request.

For a shared audience, collect owner-exported server profiles on a trusted computer. Use Node 24.24.0 and Python 3 from a verified checkout. Build the public XPI first, then create a separate private file outside the repository.

```sh
npm ci --ignore-scripts
npm run build
python3 scripts/group_catalog.py --out ../Team.xpi ../first.paperbridge ../second.paperbridge
```

Use `--out ../Team.paperbridge` for a settings-only file. The catalog accepts up to 16 distinct server profiles. Every recipient can inspect all included settings, including those for groups absent from the picker. Send separate files where disclosure boundaries differ. Never include credentials or invitations.

### Public installer

With the 0.16 service, authorized managers can see recent device activity, directory status, cumulative file counts and bytes and the latest transfer outcome. The service stores one aggregate per device and clears it on revocation. No per-document reading history is collected. Existing bindings continue working.

Use a [supported desktop build](supported-builds.md) on macOS or Windows 11 x64. Windows requires the OpenSSH Client optional feature. Install the same verified XPI on either platform. For [device approvals](membership.zh-CN.md), ask the [operator](operations.md) for the shared server profile. Legacy deployments can use private invitations.

1. Join the group. Sign in to the usual Zotero profile and sync data until the group appears. Wait for the current sync to finish.
2. Open Tools → Plugins → gear → Install Plugin From File… and choose the unextracted [PaperBridge 0.22.0 XPI](https://github.com/CrazyShout/PaperBridge/releases/download/v0.22.0/PaperBridge-0.22.0.xpi). Both platforms use the same XPI.
3. Choose Tools → PaperBridge → 导入服务器设置或邀请… and verify the group, sender and destination. For a first application with shared settings, enter your name, contact email and requested role. Send your numeric Zotero ID and ten-character device code to the administrator through a known private channel. Check 申请进度 or let the plugin poll while open. On sites with account recovery, returning members can choose 用 Zotero 账号恢复. Sites without recovery still review each device. A legacy single-device invitation activates on confirmation and should be discarded after use.
4. Use 检查服务连接 to check service access. Start Zotero normally next time. Keep your existing global sync preferences. The plugin intercepts native file transfer for the invited group while active. Other groups and the personal library retain their previous behavior.
5. Open the PaperBridge status to check the current group policy. After approval, add an authorized stored file to the group from this desktop. Zotero syncs metadata first. In automatic mode, eligible new attachments then upload without a menu action. Double-click a paper’s attachment on the other device to fetch it. For an older attachment or manual mode, sync the record, then select the attachment or a note with embedded images and choose 发布所选附件…. Add a new attachment for a revision.

PDF, single-file HTML and PNG/JPEG/GIF/WebP images are supported. Keep originals of multi-file snapshots and other formats, since this group’s native file transfer is suspended while the plugin is active. Linked URLs and files are excluded. One invited group per profile. Keep backups and finish pending work before disabling or removing PaperBridge. Without the plugin, Zotero resumes its standard behavior according to the existing preferences.

An older isolated setup continues to use its original launcher. For migration, first finish existing transfers and exit the launcher, then ask for a new invitation. Never copy profiles or device keys. See [security](../SECURITY.md) for device access and revocation.

## Group policy

After upgrading the private service, an owner or approved administrator with current write permission can open Tools → PaperBridge → 成员管理… → 群组同步设置. Choose manual, new PDFs only, or all supported new attachments. Set the per-upload cap and retry preference, then save and verify the returned policy. Existing local files, downloaded copies and edits do not trigger publication. Only add content to this group that you intend to share. See [operations](operations.md).

## Small files

Supported services can accept 2–8 new automatic uploads in one pack. Each source is at most 1 MiB, with up to 2 MiB of payload per pack. You can still open each attachment independently. Single files, manual publications and larger items follow the individual path. An existing binding stays in place when you update. Ask the operator to upgrade the service before the clients.

## Updates

For an activated 0.12.0 daily profile, finish pending work, install the new XPI over the existing add-on once and verify the service connection. Keep the profile and existing binding. The earlier placeholder feed cannot deliver this first upgrade.

Starting with 0.12.1, Zotero can periodically install compatible stable versions using the GitHub release manifest and its SHA-256 digest. This follows the native per-plugin policy. Once connected, use Tools → PaperBridge → 更多操作 → 检查更新与兼容性… for a read-only check. To apply an update immediately use the PaperBridge details in Tools → Plugins. A network error leaves the version unconfirmed. If necessary install the [reviewed release](https://github.com/CrazyShout/PaperBridge/releases/latest) manually.

A stable host in the [supported range](supported-builds.md) can run after startup checks even if its build number is new. If required interfaces are missing, look for 兼容性受限 and use its update controls. A connected daily installation can warn about an out-of-range Zotero update before restart when the host reports it. External installers and disabled add-ons may provide no warning. Pause shared edits while the menu is missing or compatibility is limited. Zotero applies its existing storage settings when the plugin is inactive. Keep your library and preferences in place.
