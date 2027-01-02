<p align="center"><img src="plugin/icon.png" width="104" height="104" alt="PaperBridge"></p>

# PaperBridge

**在日常 Zotero 里分享群组附件，保留原生批注。**

[中文指南](docs/README.zh-CN.md) · [English setup](docs/installation.md) · [Supported builds](docs/supported-builds.md) · [Service setup](service/README.md) · [许可 / License](#license)

## 升级到 Zotero 11 后菜单消失了？

在「工具 → 插件」中检查 PaperBridge 更新。若没找到，下载 [0.22.0 通用版](https://github.com/CrazyShout/PaperBridge/releases/download/v0.22.0/PaperBridge-0.22.0.xpi)，用齿轮菜单「从文件安装插件…」直接覆盖，保留原插件和文库。重启后点「工具 → PaperBridge → 检查服务连接」，打开一份已发布的 PDF。已授权设备无需重新申请。

0.22.0 已在 macOS 和 Windows 11 x64 的 Zotero 10.0.11、11.0 和 11.0.1 上验证。后续 11.x 稳定版在关键接口检查通过后继续使用。若出现「兼容性受限」或插件仍停用，请暂停修改共享附件，先查看[兼容性说明](docs/README.zh-CN.md#升级与兼容性)。

## 加入群组

**已有授权**　已开通[账号恢复](docs/membership.zh-CN.md)的群组只需审批一次。换电脑后点「用 Zotero 账号恢复」，在官网确认本人身份即可。首次使用点「首次加入，填写申请」。已提交过普通成员申请时，也可以在「等待审批」里恢复。

1. **安装一个文件。** 登录 Zotero，等左栏出现目标群组。选择「工具 → 插件 → 齿轮 → 从文件安装插件…」，打开管理员私发的组内 XPI，无需解压。
2. **选择群组。** 关闭插件管理器。只有一个匹配的群组时，直接核对群组名、编号、服务地址、姓名和邮箱。多个群组时先选一个，再点「首次加入，填写申请」，核对后提交。默认申请组员。没有弹窗时点顶部「加入群组」或「选择群组」。
3. **私发核对信息。** 点「复制核对信息」，把整条消息私发给认识你的管理员。审批后自动连接，双击附件即可阅读。待审批时可关窗口，稍后点顶部按钮查看进度。

已授权设备升级后保留原绑定。通用版可识别简介带 `[PaperBridge]` 的已加入群组，仍需管理员提供的设置。也可直接从「工具 → PaperBridge → 导入服务器设置或邀请…」选择 `.paperbridge` 文件。一次连接一个群组，其余群组和个人文库沿用原设置。

[下载 0.22.0 通用版](https://github.com/CrazyShout/PaperBridge/releases/download/v0.22.0/PaperBridge-0.22.0.xpi) · [公开稳定版](https://github.com/CrazyShout/PaperBridge/releases/latest) · [适用版本](docs/supported-builds.md) · [组员与管理员指南](docs/membership.zh-CN.md)

从 0.16.1 起，主管理员可以直接导出组内 XPI。仅在群组内分享，它包含服务器地址。公开安装包不含具体群组设置。

**修改成员角色**　主管理员打开「工具 → PaperBridge → 成员管理 → 已授权」，展开目标设备的「详情」，在「成员角色」选择管理员、组员或只读成员，点「保存角色」并确认。管理权限仅授予所选设备，改为组员或只读会撤回该账号的管理权限。[权限范围与换机步骤](docs/membership.zh-CN.md#修改成员角色)

**自动更新**　0.19.2 起，主窗口就绪约 5 秒后检查 GitHub 稳定版，每个本地自然日最多一次。Zotero 仍按原有偏好管理自动更新。「工具 → PaperBridge → 更多操作 → 检查更新与兼容性…」可以查看版本、自动更新状态与可用更新。详情见[升级说明](docs/README.zh-CN.md#升级与兼容性)。

**提醒单台设备**　在「工具 → PaperBridge → 成员管理… → 已授权 → 详情」查看自动更新设置、上次检查和失败原因。可向版本落后的设备发送提醒。未上报版本时可复制文字私发。详见[管理员指南](docs/membership.zh-CN.md#提醒一台设备)。

**群组版本要求**　0.19.0 起，主管理员在「工具 → PaperBridge → 成员管理… → 版本要求」为每一版选择「可选」「仅提醒」或「必须升级」。所有新版本默认可选。已授权设备覆盖安装即可。0.18.0 及以前的设备需要先更新一次才能收到弹窗。见[设置与撤销](docs/membership.zh-CN.md#版本要求)。

**阅读**　展开条目，双击附件。插件只管理指定群组里的附件。个人文库和其他群组保留原同步设置。

**发布**　确认群组开启自动上传后，在本机加入获准共享的 PDF、单文件 HTML 或 PNG、JPEG、GIF、WebP。新增的存储型附件会排队上传。仅添加题录不会产生文件。历史附件或手动模式可用「发布所选附件…」。不支持的格式请保留原件。请勿分享个人回执或单人邀请。

## 快速查看待办

点击 Zotero 顶部的 PaperBridge，可查看待办文件、传输状态和处理建议。管理员遇到缺件时可点「查看未上传」核对添加者。需要排障时展开「查看诊断信息」。若有入组申请或升级提示，顶部按钮会优先打开对应页面。

## 有附件名却打不开

Zotero 可以先同步附件名，原件仍在添加者的电脑上。0.20.0 起，开启自动上传的群组会在添加者的设备上查漏。请在保留原件的电脑上更新插件、同步 Zotero 并保持联网。同名的不同版本按附件编号分别核对。

管理员打开「工具 → PaperBridge → 成员管理… → 未上传」，查看本机已同步、云端尚无发布记录的附件和添加账号。点「定位附件」核对具体版本。详见[查漏补传](docs/membership.zh-CN.md#查漏补传)。

## 谁上传了附件，哪些设备已经下载

升级插件和群组服务后，打开「工具 → PaperBridge → 群组上传记录…」，查看原始发布账号、时间和附件。点击「定位」可选中本机条目。早期记录缺少可靠时间时会明确标注。

管理员在「成员管理… → 已授权」查看全组已发布 PDF 的文献总数。每台设备的「条目同步」和「本地 PDF」都使用这个分母。展开「详情」查看还差多少条目、已识别文献中多少篇需按需取回，以及附件目录的检查时间。设备只上报汇总，不上报阅读清单。参见[统计说明](docs/membership.zh-CN.md)。

## How it works

Zotero synchronizes bibliographic data and native annotations. PaperBridge checks an incremental attachment index and retrieves an attachment only when a member opens it. It verifies the bytes against the published SHA-256 and preserves the original attachment key. Published originals are immutable. On compatible managed services, the creator’s desktop can also recover missed uploads of eligible new attachments. Administrators can compare synchronized attachments with publication records.

Each group runs its own service and storage. The XPI manages a pinned, restricted OpenSSH connection inside Zotero. Legacy ZIP installers serve older isolated profiles. Members use their own Zotero accounts. They do not need a cloud client, a separate API key or manual SSH setup.

## Run your own service

1. Read the [operator guide](service/README.md) and [trust model](SECURITY.md). Prepare an isolated OpenList mount and a private Zotero group.
2. Copy the [service template](service/config.example.json) outside the checkout. Configure the group, namespace, mount, ports and restricted SSH account. Enroll the administrator and start the loopback service.
3. Start with the [invitation request template](service/request.example.json) for the owner device, then [configure approvals](docs/operations.md) or keep using private per-device invitations. Set your own host, SSH port, verified host key, recipient and permission. Deliver the generated invitation through a private channel.

There is no hosted endpoint bundled with the project. A recipient can see the destination in their invitation. An unclaimed invitation grants device enrollment to its holder. The service and storage provider can read shared attachment content. Start with a small trusted group and keep independent backups. [Verification scope](docs/validation.md) · [Operations](docs/operations.md) · [Architecture](docs/architecture.md)

## Build and test

Use the Node.js version pinned in `.node-version`, npm, Python 3.9+ and Git on macOS or Linux. Run these commands in a clean checkout.

```sh
npm ci --ignore-scripts
npm run release:local
```

The local release command tests the project, verifies the source tree and builds the XPI, `updates.json` and archives in `dist/`. See [publishing a stable release](docs/operations.md#stable-updates). It does not publish a release. The optional [OneDrive](docs/onedrive.md) and [WebDAV](docs/webdav.md) experiments have separate setup and validation requirements.

[Testing](tests/README.md) · [Contributing](CONTRIBUTING.md) · [Dependencies](docs/DEPENDENCIES.md) · [Changes](CHANGELOG.md) · [Logo](brand/README.md)

## License

PaperBridge 的原创代码和文档采用 [MITNC-1.0（No Claude）](LICENSE)。第 2 条规定了针对 Anthropic 等主体的限制，其他使用者可按条款商用。[OpenList 适配目录](deploy/openlist/LICENSE) 继续采用 AGPL-3.0-or-later。已发布的 0.21.1 及更早版本沿用各自附带的许可。

Original PaperBridge code and documentation in this revision are source-available under [MITNC-1.0](LICENSE). The [OpenList overlay](deploy/openlist/LICENSE) remains under AGPL-3.0-or-later. Zotero, OpenList and other [third-party components](docs/DEPENDENCIES.md) retain their own licenses. Earlier releases keep the terms included with them.
