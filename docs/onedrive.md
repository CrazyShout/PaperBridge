# PaperBridge 0.6.1 · OneDrive 直连试用

书目、附件记录和原生批注走 Zotero 数据同步。PDF 只在专用实例与 OneDrive 之间传输。试用仅支持事先核对并列入清单的文件。尚未验证正式文库迁移。请保留原件。

## 个人免费账号试跑

在 macOS Apple Silicon 和 Windows x64 上，可选择按需调用官方 [rclone v1.76.1](https://downloads.rclone.org/v1.76.1/)。它使用 [rclone 的应用注册](https://rclone.org/onedrive/)，在本机处理微软授权与续期。每台设备各自授权同一个个人微软账号，两端 Zotero 账号仍可不同。仅限同一位账号所有者在自己的设备上测试，不要向其他组员提供账号或配置。多人共享与成员撤权需单独验证。

登录期间 rclone 临时监听本机回调端口 53682。插件仅在检查目录、发布、回读或缺失文件下载时启动命令，结束即退出。无需后台同步客户端、常驻清单服务或自建中转。工具使用委托权限 `Files.ReadWrite` 和 `offline_access`。授权覆盖的文件可能多于专用目录。本机配置中的凭据由目录权限保护，默认没有额外加密。不要共享或备份到同步盘。

1. 先按下文「新建试用实例」在两台设备各建一个独立实例。请使用相同的清单、各自的 Zotero 数字用户 ID，加 `--tenant consumers`，不提供客户端 ID。完成 Zotero 登录、关闭群组文件同步、同步指定群组后退出两个实例。
2. 从上述官方地址分别下载 macOS ARM64 和 Windows AMD64 的压缩包，核对官方 SHA256SUMS 后解压。安装助手会二次核对可执行文件摘要。请勿使用来源不明的配置或工具。发行包不含 rclone。
3. 在两台设备的专用包目录里各运行一次下面的第一条命令。Windows 使用 `py -3` 代替 `python3`，将路径换成本机绝对路径。根据网页提示选择同一个个人微软账号，检查授权给 rclone 的权限后再自行决定。程序只接受唯一名为 OneDrive 的个人盘。如先前授权失效，可在关闭专用实例后加 `--renew`，新授权仍须匹配原目录。
4. 在第一台设备用第二条命令创建一个新目录，记录返回的目录指纹。另一台使用第三条命令连接。命令不会自动共享、发送邀请或创建公开链接。不要复制任何配置文件到另一台电脑。

```sh
python3 -B scripts/authorize_personal_drive.py --root /absolute/private/path --binary /path/to/rclone --authorize
python3 -B scripts/authorize_personal_drive.py --root /absolute/private/path --create
python3 -B scripts/authorize_personal_drive.py --root /absolute/private/path --join FOLDER_FINGERPRINT
```

5. 两台设备各自重启专用 Zotero。在「工具 → PaperBridge → 检查服务连接」核对目录，先发布一份 PDF，再在另一台打开原附件。顶栏会显示按需调用次数、已发布、回读和下载计数。重复打开使用校验后的本地缓存。确认无其他任务后可退出两端 OneDrive 桌面客户端复测。

每篇论文只指定一个发送端。上传前检查同名文件，使用 rclone 的 `--immutable`，上传后按原始 SHA-256 回读。没有云端事务锁，禁止两台设备同时写同一文件。命令失败会保留原件。主账号的编辑权限由微软管理。停止试用时退出专用实例，在微软的应用权限页面检查 rclone 的授权和其他设备用途，再决定是否撤销。撤销同一应用授权可能影响其他使用 rclone 的任务。

## 使用 PaperBridge 自有应用的 Graph 模式

此方式由插件直接请求 Microsoft Graph，无需额外可执行文件。它与上述 rclone 模式独立，切换时请使用新实例。下列创建应用、设备码登录和共享邀请步骤仅用于自有应用模式。

## 一次性应用注册

1. 由项目方在有应用注册权限的 Entra 目录创建一个桌面公共客户端。混合学校和个人微软账号的试验选“任何组织目录和个人 Microsoft 账户”，启用“允许公共客户端流”。设备代码流程不需要重定向地址或客户端密码。
2. 使用 Microsoft Graph 委托权限 `Files.ReadWrite`，以及用于续期的 `offline_access`。本插件不要求应用程序级权限。检查实际同意页，可能授权访问用户在试用目录以外的文件。学校可能要求批准第三方应用、限制设备代码流或禁止外部共享。
3. 组员仅需确认受信任的客户端 ID 和授权页，不需要注册应用。只在微软页面输入由本机 PaperBridge 发起的设备代码，切勿将代码、密码或令牌发给其他人。

官方说明见[应用注册](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app)、[公共客户端](https://learn.microsoft.com/en-us/entra/identity-platform/scenario-desktop-app-configuration)、[设备授权](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-device-code)及[应用同意策略](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/configure-user-consent)。

## 新建试用实例

管理员先从已核验的原件生成私有的 `direct-papers.json`，在组内单独交付给成员。文件仅含群组、命名空间与预期文件信息。两端必须使用相同的清单。以下为结构示例，所有值均需替换。

```json
{
  "namespace": "od-example",
  "groupId": "123",
  "papers": {
    "ATTACH01": {
      "parentItemKey": "PARENT01",
      "sizeBytes": 1378,
      "sha256": "1328aa4ee6a212306c266e72553a00061c02503f3bcd23431801db393e495718"
    }
  }
}
```

解压专用包并核验来源。运行 Python 3.9+，Windows 可以用 `py -3`。该脚本创建全新本地目录，默认手动发布，传入 `--auto` 才会自动上传清单内合格的 PDF。请勿放在网盘或同步目录内。Zotero 会检查路径是否包含云盘名称。

```sh
python3 -B scripts/provision_onedrive.py --root /absolute/private/path --pins /private/direct-papers.json --member ZOTERO_USER_ID
```

以下菜单步骤针对自有应用。个人账号按需模式完成第 1 步后，请返回上面的授权步骤。

1. 使用受支持的 Zotero 10.0.11 启动，参数为 `-no-remote -profile` 和脚本输出的路径。登录本人 Zotero，关闭所有群组的原生附件同步，等群组出现并退出后重开。没有原件的一端应先只看到书目和批注。
2. 在「工具 → PaperBridge」里设置经核对的公共应用 ID，重开独立实例。若已通过 `--client-id` 预设，可跳过此步。
3. 两端分别点「登录 Microsoft」，按提示在微软官网完成授权。A 选择「创建专用目录」。在 OneDrive 网页仅向指定的 B 账号共享该文件夹，授予测试需要的编辑权限。不能把个人 OneDrive 文件夹和学校的 OneDrive for Business 视为天然互通。先验证邀请和读取权限。
4. B 接受邀请，选择「连接共享目录」，在插件的隐藏输入框粘贴微软提供的指定人员共享链接。首次解析会接受该邀请并保存目录 ID。不要把共享链接写入 Zotero 字段。请核对两个实例的目录名称和目录所有者。
5. 手动模式选中已同步附件再点「发布所选 PDF」。接收端双击原附件打开。点顶栏查看 Graph 请求、上传分片、回读和下载次数。退出 OneDrive 桌面客户端后重测。

## 边界和回退

- **范围**。一个独立实例绑定一个私人群组和一个目录。每个允许的附件用群组 ID、附件键、父键、字节数和 SHA-256 固定。文件名为 `群组ID-附件键.pdf`。不自动接纳任意新增论文。请由管理员在分发清单前核对分享权限和官方已有附件。
- **授权**。自有应用模式由本机登录管理器保存专用续期凭据。微软访问令牌仅在内存中使用。原有 PaperBridge 会话和 OneDrive 配置互斥。服务端的 Zotero 实时授权检查不能照搬到直连模式。本模式依赖同步后的本地群组状态、预核验的清单和网盘访问权限。移除成员须同时撤销 OneDrive 共享。微软编辑者仍可能通过网页修改或删除文件。已有缓存不能远程收回。
- **自有应用模式的一致性**。通过[上传会话](https://learn.microsoft.com/en-us/graph/api/driveitem-createuploadsession?view=graph-rest-1.0)请求同名冲突失败，回读原件核对摘要。下载前查询[短期地址](https://learn.microsoft.com/en-us/graph/api/driveitem-get-content?view=graph-rest-1.0)，校验后才替换缺失缓存。本轮不自动覆盖、删除或合并文件。遇到无法解析的共享链接、微软返回未支持的文件域名或续期失败时，保留原件，记录错误码并停止操作。
- **回退**。关闭独立实例，使用原服务模式的启动器和原配置。不要给同一个文库同时开启两条上传链路。请勿公开个人配置、授权信息或测试文库。
