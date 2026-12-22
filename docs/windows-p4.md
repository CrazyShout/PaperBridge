> 此页记录旧版独立启动器。0.12 起请按[日常 Zotero 安装指南](README.zh-CN.md)直接安装 XPI。

# PaperBridge 0.11.1 · Windows 11 x64

本版本使用平台安装包。单独的 XPI 不含邀请向导或自动连接功能。向导使用 Windows 自带的 OpenSSH 客户端，不依赖 WSL。若提示 `ssh_missing`，在 Windows 设置中搜索「可选功能」，添加「OpenSSH 客户端」。安装器下载并核对独立的官方 Zotero 10.0.11，也可将已核验的官方 ZIP 放在解压目录。

## 邀请安装

1. 先用自己的 Zotero 账号加入私人群组，向管理员领取发给这台电脑的 `.paperbridge` 文件。最多 24 小时内使用一次，只能私下传递。无需创建 API key、登录百度网盘或配置 SSH。
2. 核对 ZIP 校验值，解压后双击 `Setup-PaperBridge.cmd`。选取邀请，核对 Zotero 数字用户 ID 和群组。可发布成员直接回车即可保留手动发布。输入 `AUTO` 才会扫描并发布该群组中已有和新增的本地 PDF。
3. 输入 `Y` 激活，成功后删除收到的邀请。按回车启动，在「编辑 → 设置 → 同步」登录邀请对应的 Zotero 账号，保持群组附件文件同步关闭。同步一次，看到群组后从「工具 → PaperBridge → 检查服务连接」核对权限。若自动启用未完成，退出独立实例再从启动器打开。
4. 今后运行 `%LOCALAPPDATA%\PaperBridge-Member\Start-PaperBridge.cmd`，使用期间保留启动器窗口。退出该 Zotero 后连接自动关闭。新实例独立保存数据，关闭所有群组的官方附件同步，日常 Zotero 配置保持原样。
5. 双击群组附件，首次打开才会下载。要分享新文件时，导入获准共享的存储型 PDF，先同步条目，选中附件，点「工具 → PaperBridge → 发布所选 PDF」。单篇上限 100 MiB（104,857,600 字节），超过时请联系作者 Yunjiang XU 说明文件大小和使用需求。

若设备丢失、邀请泄露或激活中断，请让管理员核对并撤销记录后再发新邀请。保留原目录和未完成任务。勿转发配置、私钥或日志。已有正常安装时继续用原启动器，重新运行向导不会覆盖配置。

可将邀请直接拖到 Setup 脚本上。邀请模式下 `-Check` 只检查本机依赖和邀请格式、期限，联网兑换在确认后执行。启动器只为当前脚本进程指定执行策略。

## 旧版会话 JSON 的兼容流程

1. 核对 ZIP 校验值，解压到本地目录。保管好管理员签发给本人的服务会话 JSON。确认可信的本机服务或 SSH 转发已连接，新版成员文件自动指定本机端口并校验文库。旧文件默认端口为 28475。
2. 双击 `Setup-PaperBridge.cmd` 选会话文件，也可以直接将会话 JSON 拖到该启动器上。先核对账号和权限，单群组自动选中，多群组输入一个序号。按回车选择手动发布，只有输入 `AUTO` 才会自动发布所选群组中已有及新增的本地存储型 PDF。
3. 输入 `Y` 确认。向导会准备独立 Zotero，核对签名、构建、插件及隔离标记，连接服务并提示是否打开。已有准备好的空配置可接着安装，已连接的配置不会被覆盖。仅本次启动的脚本进程使用指定的执行策略。
4. 在独立实例「编辑 → 设置 → 同步」登录匹配的账号，保持群组附件同步关闭。同步到群组出现后退出这个实例，运行 `%LOCALAPPDATA%\PaperBridge-Test\Start-PaperBridge.cmd`，点「工具 → PaperBridge → 检查服务连接」。首次登录前插件可能暂时不可用。
5. 手动模式下导入有权共享的 PDF，先同步条目，选中附件再点「工具 → PaperBridge → 发布所选 PDF」。其他成员同步后直接打开原附件。

自定义端口可在 PowerShell 运行 `.\Connect-Windows.ps1 -Guided -Port 28475`。加上 `-Check` 仅核对服务授权，不创建客户端。下载慢时可把已校验的官方 ZIP 放在解压目录。已配置的成员继续用原启动器，无需重新登记。

## 1. 分步安装（可选）

1. 核对管理员提供的 ZIP 校验值，解压到本地目录。不要把测试 XPI 装进正式文库。双击 `Prepare-Windows.cmd`，它只在自己的 PowerShell 子进程内运行安装脚本，不改变电脑的永久执行策略。
2. 脚本会下载官方 Zotero 10.0.11 x64 ZIP，检查 SHA-256、版本、BuildID 和程序签名。如果已下载，可把 `Zotero-10.0.11_win-x64.zip` 放到安装包解压目录。脚本还会核对 PaperBridge XPI 的哈希。
3. 成功时会看到 `[prepared]`。默认目录是 `%LOCALAPPDATA%\PaperBridge-Test`。脚本拒绝覆盖已有目录。若已存在，沿用原来的启动器，或给新试验指定另一个全新目录。
4. 双击该目录下的 `Start-PaperBridge.cmd`。在 Zotero「编辑 → 设置 → 同步」登录测试账号，关闭群组文库附件文件同步，先同步条目。群组出现后关闭这个独立实例。此时尚未连接清单服务。

## 2. 连接成员会话

先确认管理员提供的转发已连接，向导显示的端口应与本机转发一致。若服务在远端，请先建立受信任的本地 SSH 转发。无需开放路由器端口。

把本人的服务会话文件存入私有目录，避免共享盘和自动同步文件夹。打开解压目录下的 PowerShell，替换以下示例的文件路径与 `GROUP_ID`。运行时不要把密钥或令牌写到命令行。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Connect-Windows.ps1 -SessionFile "$env:USERPROFILE\.paperbridge\session-member.json" -GroupId GROUP_ID -ManualUpload
```

自动模式会将指定群组内符合条件的本地 PDF 加入发布队列。只有在已确认范围后才省略 `-ManualUpload`。若从允许执行本地脚本的 PowerShell 直接调用，多群组可以用 `-GroupId @('123','456')`。使用自定义根目录时，准备与连接两个脚本都要传相同的 `-Root`。如有需要，连接脚本可用 `-Port` 指定本地端口。

看到 `[connected]` 后重新运行启动器。打开「工具 → PaperBridge → 检查服务连接」，确认账号、群组和会话有效，再打开同一份测试附件。

## 3. 排查与退出

- `[already_configured]` 表示已有配置。续期时使用「更新服务会话」，不要删配置或重新安装。
- `[close_test_zotero_first]` 表示这个测试 profile 仍被占用。仅退出对应的 Zotero 实例。
- `[group_not_authorized]` 表示会话未获该群组权限。核对传入的数字群组 ID、成员角色和签发范围。
- `[unsupported_build]` 或菜单消失时，请核对受支持的版本与 BuildID。不要关闭 Zotero 更新或绕过版本校验。
- 断连后先恢复服务和转发，再点「立即重试待办」。不要手动另建附件来替代一次失败的下载。
- 使用插件无需整机重启。验证 WSL 重启后的自动恢复、休眠唤醒和长期可用性需要独立的维护窗口。

[Zotero Windows 便携使用说明](https://www.zotero.org/support/kb/portable_zotero) · [WSL 网络](https://learn.microsoft.com/en-us/windows/wsl/networking)

## 附件索引

首次启动会检查可用附件，之后增量检查。点同步按钮旁的 PaperBridge 可查看结果。可用「工具 → PaperBridge → 检查附件索引更新」手动触发。PDF 在打开时才下载。
