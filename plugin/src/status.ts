import { automatic, type Task } from './queue.ts';
const messages: Record<string, string> = {
  update_required:'本组需要新版 PaperBridge。请在「工具 → 插件」中更新，已连接设备无需重新申请。',
  invalid_reminder:'提醒版本无效，请先更新管理员的插件。',
  reminder_unavailable:'设备已更新或尚未上报版本，请刷新后再试。',
  reminder_cooldown:'已为这台设备提交过提醒，请在 24 小时后再试。',
  invalid_client_policy:'无法核对版本要求。请刷新后重试，最低版本不能高于主管理员当前版本。',
  client_policy_limit:'已达到 64 条更新规则上限，请先将不再使用的旧规则改为可选。',
  client_policy_changed:'版本要求已被修改。请刷新后重新核对。',
  policy_changed:'群组策略已更新，旧的自动任务已停止。核对文件后可手动发布。',
  invalid_policy:'未能核验群组同步策略，自动上传已暂停。请检查服务版本。',
  policy_size:'文件超过群组上传上限，已停止上传。请联系作者 Yunjiang XU 说明文件大小和用途。',
  repair_changed:'附件版本、添加者或上传条件已变化。请同步 Zotero 后核对原件，再手动发布。',
  gap_unsupported:'服务尚未启用查漏补传。请升级清单服务后重试。',
  invalid_batch:'无法核对附件列表，请刷新后重试。',
  gap_scan:'未能读取本机群组目录。请完成 Zotero 同步后刷新。',
  auto_missing:'新增附件在本机缺少文件。请补齐原件后手动发布。',
  auto_no_permission:'本机没有上传权限，自动任务已停止。',
  member_pin:'服务器公钥和邀请不符，已停止连接。请联系管理员。',
  member_denied:'未通过设备认证，请让管理员核对本机邀请状态。',
  member_interrupted:'连接中断，请检查网络后重试。',
  member_timeout:'连接超时，请检查网络。',
  member_forward:'未能建立本机专用连接。请检查系统 OpenSSH 与网络。',
  member_process:'无法读取系统 OpenSSH 的连接状态。',
  member_spawn:'无法启动系统 OpenSSH 客户端。',
  member_key:'系统无法读取当前设备密钥。',
  key_access:'设备密钥的文件权限过宽，请联系管理员。',
  sign_in_first: '请先在 Zotero 登录邀请对应的账号，同步到群组出现后再导入。',
  bad_invitation: '请选择管理员提供的 .paperbridge 服务器设置或原始邀请文件。',
  new_package: '请选择一个尚未使用的 .xpi 文件名。',
  new_filename: '请使用新的 .paperbridge 文件名，以免覆盖已有文件。',
  group_mismatch:'设置文件与所选群组不一致。请向该群组管理员索取正确的文件。',
  bad_server: '服务器设置不受支持或包含多余字段。请向管理员索取原始配置。',
  invalid_application: '请填写姓名、有效邮箱和申请身份。',
  identity_disabled: '这个群组尚未开通账号恢复。请联系管理员，或退出恢复后提交入组申请。',
  identity_busy: '群组服务繁忙，请稍后重新验证。现有授权不受影响。',
  identity_listener: '无法打开本机验证入口。请关闭其他正在验证的 Zotero 窗口后重试。',
  identity_browser: '无法打开浏览器，请检查默认浏览器后重新验证。',
  identity_expired: '本次验证已超时，请重新验证。',
  identity_cancelled: '已取消身份验证。',
  admin_code_expired: '核对码已过期或已被替换。请在新设备重新获取管理核对码。',
  role_changed: '该成员的角色或设备已变动，请刷新列表后再操作。',
  invalid_role: '没有可保存的角色变更，请刷新后重试。',
  role_not_connected: '请让对方先在这台电脑点「检查服务连接」，再刷新成员列表。',
  admin_code_mismatch: '管理核对码不匹配。请核对新设备编号和最新的 10 位核对码。',
  identity_denied: '未能确认本人的群组权限。请核对浏览器与桌面的 Zotero 账号是否相同，再重新验证。',
  account_not_approved: '这个 Zotero 账号还没有可恢复的群组授权。请使用首次入组申请，已有申请请等待管理员处理。',
  verification_mismatch: '核对码不匹配。请通过已知联系方式与申请人本人核对。',
  verification_locked: '核对码错误次数过多。请拒绝这次申请并让本人重新申请。',
  already_reviewed: '申请状态已改变。请刷新列表后再操作。',
  application_limit: '申请过多，请稍后再试或联系管理员核查已有申请。',
  application_conflict: '这台设备已有申请记录。请检查原申请或联系管理员。',
  membership_disabled: '当前服务还未开启入组审批，请联系管理员。',
  request_missing: '服务器未找到这份申请。请重新提交或联系管理员。',
  pending_application: '本机已有待处理申请，请先查看申请进度。',
  approval_offline: '暂时无法连接审批服务。请检查网络，稍后查看申请进度。',
  invalid_receipt: '回执与本机、群组或申请不匹配，未启用附件访问。',
  invite_expired: '邀请已过期，请联系管理员补发。',
  invite_rejected: '邀请已使用、撤销或权限有变化，请让管理员核对设备记录。',
  member_port_busy: '连接端口被占用。请退出旧的 PaperBridge 启动器后再试。',
  ssh_missing: '需要系统 OpenSSH 客户端。Windows 请在可选功能中安装 OpenSSH 客户端。',
  keygen_failed: '生成设备密钥失败，请检查本机 OpenSSH 和配置目录权限。',
  sync_busy: 'Zotero 正在同步，请等本轮结束后再导入邀请。',
  already_configured: '已绑定群组，当前设备配置未改动。',
  unsupported_attachment: '支持 PDF、单文件 HTML 快照、PNG、JPEG、GIF 和 WebP 图片。其他类型不会上传。',
  snapshot_multiple: '此快照还有配套文件。为避免只发布部分内容，已保留本机原件并停止发布。',
  drive_registration: '请核对微软应用的客户端 ID、租户和公共客户端流设置。',
  drive_unbound: '请登录 Microsoft，再选择创建或连接 OneDrive 专用目录。',
  drive_missing: '无法访问 OneDrive 或共享目录，请检查权限、邀请和学校策略。',
  drive_folder: '目录不匹配，请核对组长指定的文件夹名称与授权账号。',
  drive_bound: '本实例已绑定专用目录。切换目录请另建测试实例。',
  drive_url: '链接域名或协议未通过校验，请使用微软原始链接。',
  drive_unavailable: '未完成 OneDrive 直连，请检查网络或稍后重试。',
  drive_vault: '无法读写本机的 PaperBridge 登录记录，请核对测试实例。',
  drive_full: 'OneDrive 容量不足，请联系共享目录所有者。',
  invalid_state: '本地任务或清单未通过校验，请保留数据目录和备份，交由管理员核对。',
  not_isolated_profile: '请从原来的独立目录启动，核对配置和数据目录是否配套。',
  host_hook_unavailable: 'Zotero 接口已变更，PaperBridge 已暂停群组附件传输。请在「工具 → 插件」检查更新。',
  unsupported_build: '此 Zotero 构建尚未通过验证。请先在「工具 → 插件」中检查兼容更新，确认群组文件同步设置。',
  waiting_metadata: '等待 Zotero 同步条目，请确认账号已登录。',
  not_published: '附件尚未发布，已等待补传。请让添加者在有原件的电脑上同步 Zotero。',
  transport_failed: '连不上清单服务，请检查网络，运行“检查服务连接”。',
  cloud_unavailable: '存储服务暂时不可用，请检查 OpenList 挂载。',
  authorization_unavailable: '暂时无法核对 Zotero 群组权限，稍后重试。',
  authorization_backoff: 'Zotero 要求稍后再试，已延后请求。',
  service_busy: '服务正在处理其他传输，稍后重试。',
  permission_denied: '请核对群组成员身份、编辑权限和服务授权。',
  needs_auth: '服务授权已失效，请让管理员核对设备状态和续期记录。',
  account_changed: '账号和配置不匹配，请在 Zotero 登录邀请对应的账号。',
  local_content_changed: '本地附件与原件不同。请保留修改版，恢复原件后用工具菜单重新核验。',
  content_conflict: '文件与云端版本不同，已停止传输。请保留两份文件并核对原件。',
  parent_changed: '发布前父条目已改变。请核对文件后重建上传任务。',
  operation_conflict: '原操作与当前会话或文件不匹配，请核对原任务和快照。',
  legacy_requires_consensus: '这份附件已有官方文件，请管理员和成员先核对原件哈希。',
  isolation_broken: '官方群组文件同步设置发生变化，请先核验隔离设置。',
  restart_required: '配置已保存，请重启此 Zotero 实例。',
  namespace_change_requires_profile: '新存储空间需要新的独立配置和数据目录，以免旧缓存被误上传。',
  configuration_changed: '磁盘上的配置已变更，请重启 Zotero 后再操作。',
  renewal_not_verified: '新会话并非原会话的直接续期，请向管理员索取对应的更新文件。',
  staging_full: '服务端暂存空间不足，请管理员检查磁盘和待恢复文件。',
  staging_corrupt: '服务端暂存副本校验失败，请管理员保留原件并检查备份。',
  disk_full: '本机空间不足，释放空间后可重试。',
  member_connection: '无法建立邀请专用连接。请检查网络并关闭重复打开的成员实例。若设备已撤销，请索取新邀请。',
  pdf_over_limit: '单个附件超过 100 MiB 上限，已停止传输。请联系作者 Yunjiang XU 说明文件大小和使用需求。',
  invalid_size: '附件大小超限或传输长度异常，请检查文件和服务限制。',
  not_pdf: '文件内容不是有效的 PDF 文件头。',
  object_missing: '清单已存在，但云端文件缺失，请管理员核对备份。',
  object_corrupt: '云端文件校验失败，请管理员检查原件和备份。',
  snapshot_missing: '原上传快照缺失，请核对备份。不会用当前内容替换旧快照。',
  attachment_unavailable: 'Zotero 无法确认该附件，请先同步并检查它是否已被删除。',
  reader_in_use: '请先关闭该 PDF 的阅读器再重试。',
  select_managed_pdf: '请只选择一份已配置群组中的存储型附件。',
  task_cancelled: '原任务已取消。请核对所选附件后明确重建上传任务。',
  pending_tasks_require_resolution: '仍有待办。续期请使用原会话的更新文件，切换服务前请先处理待办。',
  invalid_config: '请核对服务地址、存储空间和群组 ID。',
  p1_requires_loopback: '请使用本机地址 http://127.0.0.1:端口/。',
  queue_failed: '无法更新传输队列，请检查数据目录和可用空间。',
  invalid_manifest: '清单格式或附件身份不匹配，已停止传输。',
  invalid_metadata: '官方附件信息不完整，请同步后重试。',
  immutable_pdf: '共享 PDF 不能原地改写，请将修改内容导出为独立副本。',
  annotation_transfer_blocked: '请导出保留批注的独立副本。',
  unsafe_filename: '文件名不适用于本机，请在 Zotero 中修正文件名。',
  attachment_deleted: '附件已删除，任务已停止。',
  group_removed: '原群组不可用，任务已停止。',
  source_changing: '文件正在变化，请等写入完成后重试。',
  path_changed: '附件位置发生变化，请重新打开。',
  operation_failed: '操作未完成，请检查连接和本地文件。',
};
export function describeError(code: string, direct: boolean | 'rclone' | 'webdav' = false) {
  if (direct === 'webdav') {
    const hint = ({
      drive_unbound:'请选择“工具 → PaperBridge → 连接坚果云 WebDAV”。',
      needs_auth:'请检查坚果云邮箱和专用应用密码，再从工具菜单重新连接。',
      drive_missing:'未找到指定多人文件夹。请确认已接受邀请，且目录位于顶层。',
      drive_folder:'找不到匹配的共享标记。请先让创建者连接，再检查邀请和目录名称。',
      permission_denied:'请检查坚果云共享权限、应用授权和 Zotero 群组编辑权限。',
      drive_full:'坚果云空间或流量不足，请检查当前账号的额度。',
      transport_failed:'坚果云传输失败，请检查授权和网络。',
      drive_unavailable:'坚果云连接未完成，请检查网络或稍后重试。',
      drive_url:'坚果云响应地址不受支持，已停止传输。',
      service_busy:'坚果云访问受限，请等待一段时间后再重试。',
      dav_unsafe:'未能验证非覆盖写入，已停止发布。请保留原件。',
      dav_listing:'坚果云返回的目录可能不完整。请使用只包含试用文件的小目录。',
      dav_protocol:'坚果云返回了无法验证的响应，请检查访问权限和服务状态。',
      drive_vault:'本机坚果云凭据不可用，请核查独立实例。',
      invalid_metadata:'坚果云文件元数据异常，已停止传输。',
    } as Record<string,string>);
    if (Object.hasOwn(hint,code)) return hint[code];
  }
  if (direct === 'rclone') {
    if (code === 'needs_auth' || code === 'drive_unbound')
      return '请在本机为此测试实例重新完成 rclone 授权，再检查连接。';
    if (code === 'drive_folder') return 'OneDrive 目录与首次绑定的目录不一致，已停止传输。';
  }
  if (direct) {
    if (code === 'needs_auth') return '请从工具菜单重新登录 Microsoft，授权后检查连接。';
    if (code === 'permission_denied') return '请检查 OneDrive 共享权限、学校策略和 Zotero 群组权限。';
    if (code === 'service_busy') return '微软服务繁忙或正在等待授权，请稍后重试。';
    if (code === 'transport_failed') return messages.drive_unavailable;
  }
  return Object.hasOwn(messages, code) ? messages[code] : messages.operation_failed;
}
export function queueSummary(rows: Task[], mode: string, now = Date.now(), activity = '', direct: boolean | 'rclone' | 'webdav' = false) {
  const pending = rows.filter(automatic);
  const attention = rows.filter((t) => ['conflict', 'needs_auth', 'blocked'].includes(t.state));
  const summary = mode + (activity ? ' · ' + activity : '') + ' · 待办 ' + pending.length + ' · 需处理 ' + attention.length;
  const problemRows = [...attention, ...pending.filter((t) => t.error)];
  const issues = problemRows.slice(0, 8).map((t) => {
    const retry =
      automatic(t) && t.nextAttemptAt && t.nextAttemptAt > now
        ? '（' + Math.ceil((t.nextAttemptAt - now) / 1000) + ' 秒后可重试）'
        : '';
    return {
      task: t.kind === 'upload' ? '上传' : '下载',
      key: t.attachmentKey || '',
      message: describeError(t.error || 'operation_failed', direct) + retry,
    };
  });
  const details = issues.map(i => i.task + ' ' + (i.key || '附件') + '  ' + i.message);
  if (problemRows.length > 8) details.push('还有 ' + (problemRows.length - 8) + ' 项待查看。');
  return { summary, details, issues, pending:pending.length, attention:attention.length,
    hasMissing:problemRows.some(t=>t.error==='not_published'),remaining:problemRows.length-issues.length };
}
