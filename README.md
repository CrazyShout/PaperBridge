<p align="center"><img src="plugin/icon.png" width="104" height="104" alt="PaperBridge"></p>

# PaperBridge

**在 Zotero 群组中共享 PDF，保留原生批注。**

Share verified PDFs in a private Zotero group while keeping the original attachments, notes and highlights.

[下载最新版 · Download](https://github.com/CrazyShout/PaperBridge/releases/latest) · [中文指南](docs/README.zh-CN.md) · [English setup](docs/installation.md) · [Self-hosting](service/README.md) · [AGPL-3.0-or-later](LICENSE)

## 组员安装

先加入 Zotero 私人群组，请管理员为这台电脑私下签发一份 `.paperbridge` 邀请。公开安装包不包含远程服务器地址或可用账号。

| 系统 | 下载安装包 | 解压后双击 |
| --- | --- | --- |
| macOS | [PaperBridge-macOS-0.11.1.zip](https://github.com/CrazyShout/PaperBridge/releases/download/v0.11.1/PaperBridge-macOS-0.11.1.zip) | `Setup-PaperBridge.command` |
| Windows 11 x64 | [PaperBridge-Windows-0.11.1.zip](https://github.com/CrazyShout/PaperBridge/releases/download/v0.11.1/PaperBridge-Windows-0.11.1.zip) | `Setup-PaperBridge.cmd` |

1. 下载对应系统的 ZIP 并解压。Mac 需要兼容的官方 Zotero、Python 3.9+ 和 OpenSSH。Windows 向导会下载并核验官方 Zotero，需要系统 OpenSSH 客户端。[支持的版本与构建](docs/supported-builds.md)
2. 选择邀请文件，核对账号、群组及权限。建议保留手动发布，输入 `Y` 确认。激活成功后删除邀请。
3. 在新打开的独立 Zotero 中登录自己的账号，保持群组附件文件同步关闭，同步一次。以后使用安装时生成的 `Start-PaperBridge` 启动器，使用期间保留窗口。

**阅读**　双击群组里的原附件。插件先检查索引，需要时才下载 PDF，后续打开优先使用已核验的本地文件。

**上传**　导入可合法共享的存储型 PDF，先同步条目，再选中附件并点击「工具 → PaperBridge → 发布所选 PDF」。修订稿应新增附件。示例配置单篇上限为 100 MiB。

安装向导使用独立配置，并关闭该实例所有群组的官方附件传输。日常 Zotero 配置保持原样。独立安装 XPI 无法导入邀请。邀请包含一次性凭据与连接信息，请勿提交到 GitHub。

## How it works

Zotero synchronizes bibliographic data and native annotations. PaperBridge checks an incremental attachment index and retrieves a PDF only when a member opens it. It verifies the bytes against the published SHA-256 and preserves the original attachment key. One published attachment refers to one immutable PDF.

Each group runs its own service and storage. The [macOS](deploy/macos/Setup.md) and [Windows](docs/windows-p4.md) installers manage a restricted SSH connection. Members use their own Zotero accounts. They do not need a cloud client, a separate API key or manual SSH setup.

## Run your own service

1. Read the [operator guide](service/README.md) and [trust model](SECURITY.md). Prepare an isolated OpenList mount and a private Zotero group.
2. Copy the [service template](service/config.example.json) outside the checkout. Configure the group, namespace, mount, ports and restricted SSH account. Enroll the administrator and start the loopback service.
3. Use the [invitation request template](service/request.example.json) privately for each device. Set your own host, SSH port, verified host key, recipient and permission. Deliver the generated invitation through a private channel.

There is no hosted endpoint bundled with the project. A recipient can see the destination in their invitation. An unclaimed invitation grants device enrollment to its holder. The service and storage provider can read PDF content. Start with a small trusted group and keep independent backups. [Verification scope](docs/validation.md) · [Operations](docs/operations.md) · [Architecture](docs/architecture.md)

## Build and test

Use the Node.js version pinned in `.node-version`, npm, Python 3.9+ and Git on macOS or Linux. Run these commands in a clean checkout.

```sh
npm ci --ignore-scripts
npm run release:local
```

The local release command tests the project, verifies the source tree and builds archives in `dist/`. It does not publish a release. The optional [OneDrive](docs/onedrive.md) and [WebDAV](docs/webdav.md) experiments have separate setup and validation requirements.

[Testing](tests/README.md) · [Contributing](CONTRIBUTING.md) · [Dependencies](docs/DEPENDENCIES.md) · [Changes](CHANGELOG.md) · [Logo](brand/README.md)
