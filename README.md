<p align="center"><img src="plugin/icon.png" width="104" height="104" alt="PaperBridge"></p>

# PaperBridge

**在日常 Zotero 里分享群组附件，保留原生批注。**

[中文指南](docs/README.zh-CN.md) · [English setup](docs/installation.md) · [Supported builds](docs/supported-builds.md) · [Service setup](service/README.md)

## 组员安装 · 0.12.1

[下载 0.12.1 安装包](https://github.com/CrazyShout/PaperBridge/releases/download/v0.12.1/PaperBridge-0.12.1.xpi) · [版本说明与校验值](https://github.com/CrazyShout/PaperBridge/releases/tag/v0.12.1)

本版支持[已验证的 Zotero 10.0.11 构建](docs/supported-builds.md)。已在日常 Zotero 中激活 0.12.0 的成员，请先完成待办，再按第 2 步覆盖安装一次，跳过第 3 步。

1. 在日常 Zotero 登录并同步到目标群组出现。Mac 和 Windows 11 x64 使用同一个 `PaperBridge-0.12.1.xpi`，需要系统 OpenSSH 客户端。先核对管理员提供的版本与校验值。
2. 打开「工具 → 插件」，点击齿轮 →「从文件安装插件…」，选择 XPI。关闭插件管理器。
3. 从「工具 → PaperBridge → 导入群组邀请…」选取本人的 `.paperbridge`。核对账号和群组，再确认激活。每台电脑用一份，最长 24 小时内领取，激活后删除邀请。以后直接启动 Zotero。

**自动更新**　从 0.12.1 起，Zotero 使用 GitHub 最新稳定版的更新清单，按你的插件更新偏好安装兼容版本。「工具 → PaperBridge → 检查更新与兼容性…」可以查看版本、自动更新状态与可用更新。详情见[升级说明](docs/README.zh-CN.md#升级与兼容性)。

**阅读**　展开条目，双击附件。插件只管理指定群组里的附件。个人文库和其他群组保留原同步设置。

**发布**　手动添加存储型附件，先同步题录，选中附件或带图片的笔记，点「发布所选附件…」。支持 PDF、单文件 HTML 快照和 PNG、JPEG、GIF、WebP 图片。指定群组的其他文件类型请保留原件，当前不会传输。请勿在群里分享邀请或本机配置。

## How it works

Zotero synchronizes bibliographic data and native annotations. PaperBridge checks an incremental attachment index and retrieves an attachment only when a member opens it. It verifies the bytes against the published SHA-256 and preserves the original attachment key. Published originals are immutable.

Each group runs its own service and storage. The XPI manages a pinned, restricted OpenSSH connection inside Zotero. Legacy ZIP installers serve older isolated profiles. Members use their own Zotero accounts. They do not need a cloud client, a separate API key or manual SSH setup.

## Run your own service

1. Read the [operator guide](service/README.md) and [trust model](SECURITY.md). Prepare an isolated OpenList mount and a private Zotero group.
2. Copy the [service template](service/config.example.json) outside the checkout. Configure the group, namespace, mount, ports and restricted SSH account. Enroll the administrator and start the loopback service.
3. Use the [invitation request template](service/request.example.json) privately for each device. Set your own host, SSH port, verified host key, recipient and permission. Deliver the generated invitation through a private channel.

There is no hosted endpoint bundled with the project. A recipient can see the destination in their invitation. An unclaimed invitation grants device enrollment to its holder. The service and storage provider can read shared attachment content. Start with a small trusted group and keep independent backups. [Verification scope](docs/validation.md) · [Operations](docs/operations.md) · [Architecture](docs/architecture.md)

## Build and test

Use the Node.js version pinned in `.node-version`, npm, Python 3.9+ and Git on macOS or Linux. Run these commands in a clean checkout.

```sh
npm ci --ignore-scripts
npm run release:local
```

The local release command tests the project, verifies the source tree and builds the XPI, `updates.json` and archives in `dist/`. See [publishing a stable release](docs/operations.md#stable-updates). It does not publish a release. The optional [OneDrive](docs/onedrive.md) and [WebDAV](docs/webdav.md) experiments have separate setup and validation requirements.

[Testing](tests/README.md) · [Contributing](CONTRIBUTING.md) · [Dependencies](docs/DEPENDENCIES.md) · [Changes](CHANGELOG.md) · [Logo](brand/README.md)
