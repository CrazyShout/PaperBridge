<p align="center"><img src="plugin/icon.png" width="104" height="104" alt="PaperBridge"></p>

# PaperBridge

**在日常 Zotero 里分享群组附件，保留原生批注。**

[中文指南](docs/README.zh-CN.md) · [English setup](docs/installation.md) · [Supported builds](docs/supported-builds.md) · [Service setup](service/README.md)

## 加入群组

1. **安装一个文件。** 登录 Zotero，等左栏出现目标群组。选择「工具 → 插件 → 齿轮 → 从文件安装插件…」，打开管理员私发的组内 XPI，无需解压。
2. **确认申请。** 关闭插件管理器，在申请窗口核对群组、服务地址、姓名和联系邮箱，点「提交申请」。没有弹窗就点顶部「加入群组」。默认身份为组员，需要其他身份再点「更改身份」。
3. **私发核对信息。** 点「复制核对信息」，把整条消息私发给认识你的管理员。审批后自动连接，双击附件即可阅读。待审批时可关窗口，稍后点顶部按钮查看进度。

已有授权的设备更新后无需重新申请。管理员如果发的是通用版和单独的 `.paperbridge` 文件，先装通用版，再点顶部「连接群组」选择设置文件。旧版个人邀请只供收件人本人使用。

[下载 0.16.1 通用版](https://github.com/CrazyShout/PaperBridge/releases/download/v0.16.1/PaperBridge-0.16.1.xpi) · [公开稳定版](https://github.com/CrazyShout/PaperBridge/releases/latest) · [适用版本](docs/supported-builds.md) · [组员与管理员指南](docs/membership.zh-CN.md)

从 0.16.1 起，主管理员可以直接导出组内 XPI。仅在群组内分享，它包含服务器地址。公开安装包不含具体群组设置。

**自动更新**　从 0.12.1 起，Zotero 使用 GitHub 最新稳定版的更新清单，按你的插件更新偏好安装兼容版本。「工具 → PaperBridge → 更多操作 → 检查更新与兼容性…」可以查看版本、自动更新状态与可用更新。详情见[升级说明](docs/README.zh-CN.md#升级与兼容性)。

**阅读**　展开条目，双击附件。插件只管理指定群组里的附件。个人文库和其他群组保留原同步设置。

**发布**　确认群组开启自动上传后，在本机加入获准共享的 PDF、单文件 HTML 或 PNG、JPEG、GIF、WebP。仅本地新增的存储型附件参与排队。仅添加题录不会产生文件。历史附件或手动模式可用「发布所选附件…」。不支持的格式请保留原件。请勿分享个人回执或单人邀请。

## How it works

Zotero synchronizes bibliographic data and native annotations. PaperBridge checks an incremental attachment index and retrieves an attachment only when a member opens it. It verifies the bytes against the published SHA-256 and preserves the original attachment key. Published originals are immutable.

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
