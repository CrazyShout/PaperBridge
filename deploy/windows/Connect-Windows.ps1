param(
    [string]$Root = (Join-Path $env:LOCALAPPDATA 'PaperBridge-Test'),
    [string]$SessionFile,
    [string[]]$GroupId,
    [ValidateRange(1,65535)][int]$Port = 28475,
    [switch]$ManualUpload,
    [switch]$Guided,
    [switch]$Check,
    [string]$ZoteroArchive
)
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'Member-Invite.ps1')
$link=$null
$invite=$null
function Confirm-GroupList([string[]]$Ids) {
    if ($Ids.Count -lt 1 -or $Ids.Count -gt 100 -or
        @($Ids | Where-Object { $_ -cnotmatch '\A[1-9][0-9]{0,14}\z' }).Count -gt 0 -or
        @($Ids | Sort-Object -Unique).Count -ne $Ids.Count) { throw 'invalid_group' }
}

function Select-Session {
    Add-Type -AssemblyName System.Windows.Forms
    $picker = New-Object System.Windows.Forms.OpenFileDialog
    $picker.Title = '请选择管理员签发给本人的 PaperBridge 邀请文件'
    $picker.Filter = 'PaperBridge 邀请或成员会话|*.paperbridge;*.json'
    try {
        if ($picker.ShowDialog() -ne 'OK') { throw 'cancelled' }
        return $picker.FileName
    } finally { $picker.Dispose() }
}

function Confirm-Client {
    $package = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'package.json') -Raw | ConvertFrom-Json
    $xpi = Join-Path $Root 'profile\extensions\paperbridge@local.research.xpi'
    if ((Get-FileHash -LiteralPath $xpi -Algorithm SHA256).Hash.ToLowerInvariant() -cne $package.xpiSHA256) { throw 'xpi_hash_mismatch' }
    $exe = Join-Path $Root 'app\Zotero_win-x64\zotero.exe'
    $ini = Get-Content -LiteralPath (Join-Path $Root 'app\Zotero_win-x64\app\application.ini') -Raw
    if ($ini -notmatch '(?m)^Version=10\.0\.11\r?$' -or $ini -notmatch '(?m)^BuildID=20261216210303\r?$') { throw 'unsupported_build' }
    $signature = Get-AuthenticodeSignature -LiteralPath $exe
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Corporation for Digital Scholarship') { throw 'vendor_signature_unverified' }
}

function Show-Launch {
    Write-Host ('以后请运行 ' + (Join-Path $Root 'Start-PaperBridge.cmd'))
    if ($invite) {Write-Host '请保留启动器窗口，退出此 Zotero 后连接自动关闭。'}
    Write-Host '启动时只检查附件索引，打开论文时才下载 PDF。'
    Write-Host '首次使用请到「编辑 → 设置 → 同步」登录同一账号，保持群组附件同步关闭。'
    Write-Host '邀请模式登录后自动启用。旧会话模式请同步后重开实例。'
    if ((Read-Host '回车立即打开，输入 N 稍后打开') -ne 'N') {
        if ($invite) { Start-InstalledMember $Root; return }
        Start-Process -FilePath (Join-Path $Root 'app\Zotero_win-x64\zotero.exe') -ArgumentList ('-no-remote -profile "' + (Join-Path $Root 'profile') + '"')
    }
}

try {
    if ($Guided -and -not $SessionFile) { $SessionFile = Select-Session }
    if ($Guided -and -not $PSBoundParameters.ContainsKey('Root') -and [IO.Path]::GetExtension($SessionFile) -ieq '.paperbridge') {
        $Root=Join-Path $env:LOCALAPPDATA 'PaperBridge-Member'
    }
    if ($Root -notmatch '\A[A-Za-z]:\\') { throw 'local_root_required' }
    $Root = [IO.Path]::GetFullPath($Root)
    if (-not $Guided -and -not $Check) { Confirm-GroupList $GroupId }
    $exists = Test-Path -LiteralPath $Root
    if ($exists -and -not $Check) {
        if (-not (Test-Path -LiteralPath (Join-Path $Root 'paperbridge-install.json') -PathType Leaf)) { throw 'new_root_required' }
        if (Test-Path -LiteralPath (Join-Path $Root 'profile\group-cloud-sync.json')) {
            if (-not $Guided) { throw 'already_configured' }
            $existing = Get-Content -LiteralPath (Join-Path $Root 'profile\group-cloud-sync.json') -Raw -Encoding UTF8 | ConvertFrom-Json
            $bound = Get-Content -LiteralPath (Join-Path $Root 'data\.zgcs-isolated.json') -Raw -Encoding UTF8 | ConvertFrom-Json
            if (-not (Get-Acl -LiteralPath $Root).AreAccessRulesProtected -or
                $existing.profileId -ne $bound.profileId -or $existing.dataDir -ne (Join-Path $Root 'data') -or
                $bound.profileDir -ne (Join-Path $Root 'profile')) { throw 'isolation_marker_mismatch' }
            Confirm-Client
            Write-Host '已有独立环境，配置已保留，未使用新邀请。重新登记请联系管理员。'
            if ((Read-Host '输入 Y 打开，回车退出') -eq 'Y') {
                if ($existing.relay) {Start-InstalledMember $Root;return}
                Start-Process -FilePath (Join-Path $Root 'app\Zotero_win-x64\zotero.exe') -ArgumentList ('-no-remote -profile "' + (Join-Path $Root 'profile') + '"')
            }
            return
        }
    }
    if (-not $SessionFile) { throw 'local_session_required' }
    if (-not [IO.Path]::IsPathRooted($SessionFile)) { $SessionFile = Join-Path (Get-Location).Path $SessionFile }
    if ($SessionFile -notmatch '\A[A-Za-z]:\\') { throw 'local_session_required' }
    $file = Get-Item -LiteralPath $SessionFile -Force
    if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $file.Length -gt 16384) { throw 'invalid_service_session' }
    try { $session = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8 | ConvertFrom-Json }
    catch { throw 'invalid_service_session' }
    if ($file.Extension -ieq '.paperbridge') {
        $invite=$session
        Confirm-Invitation $invite
        if ($Check) {Write-Host '[checked] 已核对邀请格式和有效期，尚未联网激活。';return}
        if (-not $Guided -or $PSBoundParameters.ContainsKey('Port')) {throw 'new_root_required'}
        if ($exists) {
            if ($PSBoundParameters.ContainsKey('Root')) { throw 'new_root_required' }
            # A failed install may have spent its invite. Keep all prior files untouched.
            $Root=Join-Path $env:LOCALAPPDATA ('PaperBridge-Member-'+[Guid]::NewGuid().ToString('N').Substring(0,8))
            Write-Host ('上一次安装未完成，原目录已保留。新目录 '+$Root)
        }
        Write-Host ('仅导入管理员私下签发的邀请。账号 ID '+$invite.userId+' · 群组 '+$invite.groupId)
        $access = if ($invite.write) { '可发布' } else { '只读' }
        Write-Host ('权限为'+$access+'，领取截止 '+[DateTimeOffset]::FromUnixTimeMilliseconds($invite.deadline).LocalDateTime.ToString('yyyy-MM-dd HH:mm'))
        $ManualUpload=$true
        if ($invite.write) {
            $ManualUpload=(Read-Host '回车手动发布，输入 AUTO 自动发布本群组已有及新增的本地 PDF') -cne 'AUTO'
        }
        if ((Read-Host '独立实例会关闭所有群组的官方附件同步。输入 Y 确认配置并激活本设备') -ne 'Y') {throw 'cancelled'}
        & (Join-Path $PSScriptRoot 'Prepare-Windows.ps1') -Root $Root -ZoteroArchive $ZoteroArchive -Quiet
        if (-not $? -or -not (Test-Path -LiteralPath (Join-Path $Root 'paperbridge-install.json'))) {throw 'prepare_failed'}
        Confirm-Client
        $Dir=Join-Path $Root 'profile\member-private'
        $session=Register-Invitation $invite $Dir
        $link=Open-MemberLink $invite $Dir 'device'
    }
    if ($session.token -isnot [string] -or $session.token -cnotmatch '\A[a-f0-9]{64}\z' -or [string]$session.userId -notmatch '\A[1-9][0-9]{0,14}\z') { throw 'invalid_service_session' }
    if ($session.PSObject.Properties.Name -contains 'localPort') {
        if (($session.localPort -isnot [int] -and $session.localPort -isnot [long]) -or $session.localPort -lt 1 -or $session.localPort -gt 65535) { throw 'invalid_service_session' }
        if (-not $PSBoundParameters.ContainsKey('Port')) { $Port = $session.localPort }
    }
    $pinned = $session.PSObject.Properties.Name -contains 'storageNamespace'
    if ($pinned -and ($session.storageNamespace -isnot [string] -or $session.storageNamespace -cnotmatch '\A[A-Za-z0-9_-]{8,64}\z')) { throw 'invalid_service_session' }
    if ($Guided) { Write-Host ('1/3  正在核对本机端口 ' + $Port + ' 的成员权限…') }
    $endpoint = 'http://127.0.0.1:' + $Port + '/'
    $request = [Net.HttpWebRequest]::Create($endpoint + 'v1/session')
    $request.Proxy = $null; $request.AllowAutoRedirect = $false; $request.Timeout = 20000; $request.ReadWriteTimeout = 20000
    $request.Headers.Add('Authorization', ('Bearer ' + $session.token))
    try { $response = $request.GetResponse() }
    catch [Net.WebException] {
        if ($_.Exception.Response) {
            $status = [int]$_.Exception.Response.StatusCode
            $_.Exception.Response.Dispose()
            if ($status -eq 401) { throw 'session_rejected' }
            if ($status -eq 403) { throw 'group_not_authorized' }
        }
        throw 'service_unreachable'
    }
    try {
        if ([int]$response.StatusCode -ne 200) { throw 'service_response_rejected' }
        $stream = $response.GetResponseStream()
        try {
            $buffer = New-Object byte[] 16385
            $length = 0
            while ($length -lt $buffer.Length) {
                $read = $stream.Read($buffer, $length, $buffer.Length - $length)
                if ($read -eq 0) { break }
                $length += $read
            }
            if ($length -gt 16384) { throw 'invalid_service_info' }
            $info = [Text.Encoding]::UTF8.GetString($buffer, 0, $length) | ConvertFrom-Json
        } finally { $stream.Dispose() }
    } finally { $response.Dispose() }
    if (($info.schemaVersion -isnot [int] -and $info.schemaVersion -isnot [long]) -or $info.schemaVersion -ne 1 -or [string]$info.userId -ne [string]$session.userId -or $info.storageNamespace -cnotmatch '\A[A-Za-z0-9_-]{8,64}\z') { throw 'service_identity_mismatch' }
    if ($pinned -and $session.storageNamespace -cne $info.storageNamespace) { throw 'deployment_mismatch' }
    $limit = 67108864
    if ($null -ne $info.maxBytes) {
        if (($info.maxBytes -isnot [int] -and $info.maxBytes -isnot [long]) -or $info.maxBytes -lt 8 -or $info.maxBytes -gt 536870912) { throw 'invalid_service_info' }
        $limit = $info.maxBytes
    }
    if ($info.groups -isnot [array] -or $info.userId -isnot [string] -or $info.storageNamespace -isnot [string] -or
        @($info.groups | Where-Object { $_.groupId -isnot [string] -or $_.write -isnot [bool] }).Count) { throw 'invalid_service_info' }
    Confirm-GroupList @($info.groups | ForEach-Object { $_.groupId })
    if ($null -ne $info.expiresAt) {
        if ($info.expiresAt -isnot [long] -and $info.expiresAt -isnot [int]) { throw 'invalid_service_info' }
        if ($info.expiresAt -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) { throw 'session_rejected' }
    }
    if ($Guided -or $Check) {
        Write-Host ('已核验账号 ID ' + $info.userId + '，单文件上限 ' + ($limit / 1MB) + ' MiB。')
        if ($null -ne $info.expiresAt) {
            $until = [DateTimeOffset]::FromUnixTimeMilliseconds($info.expiresAt).LocalDateTime.ToString('yyyy-MM-dd HH:mm')
            Write-Host ('成员会话到期时间（本地）' + $until)
        }
        $index = 0
        foreach ($g in $info.groups) {
            $index++
            $access = if ($g.write) { '可发布' } else { '只读' }
            Write-Host ('  ' + $index + '. 群组 ' + $g.groupId + '  ' + $access)
        }
        if ($Check) { Write-Host '[checked] 未写入文件。'; return }
        $number = 1
        if ($index -gt 1) {
            do {
                $choice = Read-Host '选择一个群组序号，直接回车取消'
                if (-not $choice) { throw 'cancelled' }
            } until ([int]::TryParse($choice, [ref]$number) -and $number -ge 1 -and $number -le $index)
        }
        $GroupId = @($info.groups[$number - 1].groupId)
    }
    $hasWriter = $false
    foreach ($id in $GroupId) {
        $grants = @($info.groups | Where-Object { $_.groupId -is [string] -and $_.groupId -ceq $id })
        if ($grants.Count -ne 1 -or $grants[0].write -isnot [bool]) { throw 'group_not_authorized' }
        if ($grants[0].write) { $hasWriter = $true }
    }
    if ($Guided -and -not $invite) {
        $ManualUpload = $true
        if ($hasWriter) {
            Write-Host '手动发布只传你选中的 PDF。自动发布会扫描该群组已有及新增的本地存储型 PDF。'
            $ManualUpload = (Read-Host '直接回车使用手动发布，输入 AUTO 启用自动发布') -cne 'AUTO'
        }
        $mode = if ($ManualUpload) { '不自动发布' } else { '自动发布' }
        Write-Host ('2/3  群组 ' + $GroupId[0] + ' · ' + $mode + ' · ' + $Root)
        Write-Host '此实例所有群组的官方附件同步都会关闭。不会更改日常 Zotero 配置。'
        if ((Read-Host '确认配置请输入 Y，直接回车取消') -ne 'Y') { throw 'cancelled' }
        if (-not $exists) {
            & (Join-Path $PSScriptRoot 'Prepare-Windows.ps1') -Root $Root -ZoteroArchive $ZoteroArchive -Quiet
            if (-not $?) { throw 'prepare_failed' }
        }
    }
    if (-not (Get-Acl -LiteralPath $Root).AreAccessRulesProtected) { throw 'private_root_required' }
    $install = Get-Content -LiteralPath (Join-Path $Root 'paperbridge-install.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $profile = $install.profileDir; $data = $install.dataDir
    if ($profile -ne (Join-Path $Root 'profile') -or $data -ne (Join-Path $Root 'data')) { throw 'isolation_marker_mismatch' }
    foreach ($dir in @($Root, $profile, $data)) {
        if ((Get-Item -LiteralPath $dir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'unsafe_root' }
    }
    $marker = Get-Content -LiteralPath (Join-Path $data '.zgcs-isolated.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($install.schemaVersion -ne 1 -or $marker.profileId -ne $install.profileId -or $marker.profileDir -ne $profile) { throw 'isolation_marker_mismatch' }
    foreach ($name in @('parent.lock', '.parentlock')) {
        $lockPath = Join-Path $profile $name
        if (Test-Path -LiteralPath $lockPath) {
            try { $lock = [IO.File]::Open($lockPath, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None); $lock.Dispose() }
            catch { throw 'close_test_zotero_first' }
        }
    }
    $configPath = Join-Path $profile 'group-cloud-sync.json'
    if (Test-Path -LiteralPath $configPath) { throw 'already_configured' }
    if ($Guided) {
        Confirm-Client
        if ($null -ne $info.expiresAt -and $info.expiresAt -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) { throw 'session_rejected' }
    }
    $config = @{schemaVersion=1;profileId=$install.profileId;dataDir=$data;storageNamespace=$info.storageNamespace;groupIds=@($GroupId);endpoint=$endpoint;sessionToken=$session.token;expectedUserId=[string]$info.userId;autoUpload=($hasWriter -and -not $ManualUpload);maxBytes=$limit;standardHashes=@{}}
    if ($invite) {
        if ($info.groups.Count -ne 1 -or $info.groups[0].groupId -cne $invite.groupId -or $info.groups[0].write -ne $invite.write) {throw 'invite_rejected'}
        $config.relay=@{host=$invite.host;sshUser=$invite.sshUser;hostKey=$invite.hostKey;localPort=$invite.localPort;remotePort=$invite.remotePort;sshPort=$invite.sshPort}
        if ($link -and -not $link.HasExited) {$link.Kill();$link.WaitForExit()}
        $link=$null
    }
    $bytes = (New-Object Text.UTF8Encoding($false)).GetBytes(($config | ConvertTo-Json -Depth 10))
    $tempPath = $configPath + '.' + [Guid]::NewGuid().ToString() + '.tmp'
    $file = [IO.File]::Open($tempPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $file.Write($bytes,0,$bytes.Length); $file.Flush() } finally { $file.Dispose() }
    [IO.File]::Move($tempPath, $configPath)
    if ($Guided) {
        if ($invite) {Install-MemberLauncher $Root; Write-Host '设备已激活。请删除收到的邀请文件。'}
        Write-Host '3/3  [connected] 已完成。'
        Show-Launch
    } else {
        Write-Host '[connected] Start the isolated test profile again. Its Zotero account must match the service session.'
    }
} catch {
    $code = $_.Exception.Message
    if ($code -cnotmatch '\A[a-z_]+\z') { $code = 'connection_failed' }
    $tips = @{
        deployment_mismatch = '端口连接到了其他文库，请核对成员文件和本机转发。'
        service_identity_mismatch = '会话对应的成员与服务账号不一致，请核对成员文件。'
        invite_rejected = '邀请已使用、已撤销或群组权限已变更，请联系管理员。'
        member_port_busy = '连接端口已占用，请关闭其他成员实例。'
        invite_expired = '邀请已过期，请联系管理员重新签发。'
        member_connection = '设备连接失败，请检查网络和邀请有效性。若已激活，请先撤销设备再重发。'
        bad_invitation = '无法识别邀请文件，请使用管理员提供的原始邀请。'
        ssh_missing = '请从 Windows 可选功能中安装 OpenSSH 客户端，再重新打开。'
        already_configured = '已有配置，请使用原 Start-PaperBridge.cmd。续期请点「工具 → PaperBridge → 更新服务会话」。'
        new_root_required = '目录已有其他内容，请选择空闲的新路径，原文件已保留。'
        local_session_required = '请选择本机私有目录中的邀请或会话文件。'
        invalid_service_session = '请选择管理员签发给本人的邀请或会话文件。'
        session_rejected = '会话无效或已过期，请联系管理员续期。'
        service_unreachable = '请检查本机清单服务或 SSH 转发和端口。'
        group_not_authorized = '请管理员核对该账号的群组与权限。'
        close_test_zotero_first = '请先退出对应的独立 Zotero，然后重试。'
        xpi_hash_mismatch = '插件不匹配，请核对安装包及现有目录。'
        cancelled = '已取消。'
    }
    if ($invite -and $code -in @('service_unreachable','session_rejected','connection_failed')) {
        Write-Host ('['+$code+'] 请检查网络，联系管理员核对设备是否已激活。如已激活，先撤销再重新签发。')
        exit 1
    }
    if ($tips[$code]) { Write-Host ('[' + $code + '] ' + $tips[$code]) }
    else { Write-Host ('[' + $code + '] 请保留目录，向管理员提供方括号中的错误码。') }
    exit 1
} finally {
    if ($link -and -not $link.HasExited) {$link.Kill();$link.WaitForExit()}
}
