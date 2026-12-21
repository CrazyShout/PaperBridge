# Called by the signed-build setup checks, in an isolated profile.
function Confirm-MemberUser($Invite) {
    if ($Invite.sshUser -isnot [string] -or $Invite.sshUser -cnotmatch '\A[a-z_][a-z0-9_-]{0,31}\z' -or $Invite.sshUser -ceq 'root') {
        throw 'bad_invitation'
    }
}

function Confirm-Invitation($Invite) {
    Confirm-MemberUser $Invite
    if ($Invite.kind -cne 'paperbridge-invite-v1' -or $Invite.write -isnot [bool] -or
        $Invite.deadline -isnot [long] -or $Invite.inviteId -cnotmatch '\A[a-f0-9-]{36}\z' -or
        $Invite.storageNamespace -cnotmatch '\A[A-Za-z0-9_-]{8,64}\z' -or
        $Invite.code -cnotmatch '\A[a-f0-9]{64}\z' -or $Invite.joinKey -cnotmatch '\A[A-Za-z0-9+/=]{300,1600}\z' -or
        $Invite.hostKey -cnotmatch '\Assh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}\z') { throw 'bad_invitation' }
    foreach ($k in @('userId','groupId','host','hostKey','code','joinKey','storageNamespace','inviteId')) {
        if ($Invite.$k -isnot [string]) { throw 'bad_invitation' }
    }
    if ($Invite.userId -cnotmatch '\A[1-9][0-9]{0,14}\z' -or $Invite.groupId -cnotmatch '\A[1-9][0-9]{0,14}\z') {throw 'bad_invitation'}
    if ($Invite.deadline -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) {throw 'invite_expired'}
    foreach ($name in @('localPort','remotePort','sshPort')) {
        $n=$Invite.$name
        if (($n -isnot [int] -and $n -isnot [long]) -or $n -lt 1 -or $n -gt 65535 -or ($name -ne 'sshPort' -and $n -lt 1024)) { throw 'bad_invitation' }
    }
    if ($Invite.host -cnotmatch '\A[0-9]{1,3}(\.[0-9]{1,3}){3}\z') {throw 'bad_invitation'}
    $ip=[System.Net.IPAddress]::Parse($Invite.host)
    if ($ip.ToString() -cne $Invite.host -or $ip.GetAddressBytes()[0] -ge 224 -or
        $Invite.host -match '^(0|127|10|169\.254|192\.168|172\.(1[6-9]|2[0-9]|3[01]))\.') {throw 'bad_invitation'}
    foreach($tool in @('ssh','ssh-keygen')) {
        if (-not (Test-Path -LiteralPath "$env:SystemRoot\System32\OpenSSH\$tool.exe" -PathType Leaf)) {throw 'ssh_missing'}
    }
}

function Open-MemberLink($Invite,[string]$Dir,[string]$Key) {
    Confirm-MemberUser $Invite
    $probe=New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback,[int]$Invite.localPort)
    try { $probe.ExclusiveAddressUse=$true; $probe.Start() } catch {throw 'member_port_busy'} finally {$probe.Stop()}
    $argsList=@('-F','none','-NT','-o','BatchMode=yes','-o','IdentitiesOnly=yes','-o','IdentityAgent=none',
        '-o','ForwardAgent=no','-o','GlobalKnownHostsFile=none','-o','UserKnownHostsFile=known_hosts',
        '-o','HostKeyAlias=paperbridge-member','-o','StrictHostKeyChecking=yes','-o','HostKeyAlgorithms=ssh-ed25519',
        '-o','UpdateHostKeys=no','-o','ConnectTimeout=12','-o','ExitOnForwardFailure=yes','-o','ServerAliveInterval=15',
        '-o','ServerAliveCountMax=3','-i',$Key,'-p',[string]$Invite.sshPort,
        '-L',('127.0.0.1:'+$Invite.localPort+':127.0.0.1:'+$Invite.remotePort),($Invite.sshUser+'@'+$Invite.host))
    $proc=Start-Process -FilePath "$env:SystemRoot\System32\OpenSSH\ssh.exe" -WorkingDirectory $Dir -WindowStyle Hidden -ArgumentList $argsList -PassThru
    try {
        for ($i=0;$i -lt 75;$i++) {
            Start-Sleep -Milliseconds 200
            if ($proc.HasExited) {break}
            $req=[Net.HttpWebRequest]::Create('http://127.0.0.1:'+$Invite.localPort+'/v1/session')
            $req.Proxy=$null; $req.AllowAutoRedirect=$false; $req.Timeout=1200
            try { $req.GetResponse().Dispose() }
            catch [Net.WebException] {
                if ($_.Exception.Response) {
                    $status=[int]$_.Exception.Response.StatusCode
                    $_.Exception.Response.Dispose()
                    if ($status -eq 401 -and -not $proc.HasExited) {return $proc}
                }
            }
        }
        throw 'member_connection'
    } catch {
        if (-not $proc.HasExited) {$proc.Kill();$proc.WaitForExit()}
        throw
    }
}

function Register-Invitation($Invite,[string]$Dir) {
    $key=Join-Path $Dir 'join'
    $identity=Join-Path $Dir 'device'
    $known=Join-Path $Dir 'known_hosts'
    if (-not (Get-Acl -LiteralPath $Root).AreAccessRulesProtected) { throw 'private_root_required' }
    New-Item -ItemType Directory -Path $Dir -ErrorAction Stop | Out-Null
    [IO.File]::WriteAllText($known,('paperbridge-member '+$Invite.hostKey+[char]10),[Text.Encoding]::ASCII)
    $generate=Start-Process -FilePath "$env:SystemRoot\System32\OpenSSH\ssh-keygen.exe" -WorkingDirectory $Dir -ArgumentList '-q -t ed25519 -N "" -C PaperBridge -f device' -WindowStyle Hidden -PassThru -Wait
    if ($generate.ExitCode -ne 0) { throw 'keygen_failed' }
    $pub=((Get-Content -LiteralPath ($identity+'.pub') -Raw).Trim().Split(' ')[0..1] -join ' ')
    if ($pub -cnotmatch '\Assh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}\z') { throw 'keygen_failed' }
    $random=New-Object byte[] 32
    $rng=[Security.Cryptography.RandomNumberGenerator]::Create()
    try {$rng.GetBytes($random)} finally {$rng.Dispose()}
    $secret=[BitConverter]::ToString($random).Replace('-','').ToLowerInvariant()
    $hasher=[Security.Cryptography.SHA256]::Create()
    try {$hash=[BitConverter]::ToString($hasher.ComputeHash([Text.Encoding]::ASCII.GetBytes($secret))).Replace('-','').ToLowerInvariant()} finally {$hasher.Dispose()}
    $body=@{code=$Invite.code;storageNamespace=$Invite.storageNamespace;userId=$Invite.userId;groupId=$Invite.groupId;device=$pub;bearerHash=$hash}
    $bytes=[Text.Encoding]::UTF8.GetBytes(($body|ConvertTo-Json -Compress))
    $proc=$null
    try {
        [IO.File]::WriteAllBytes($key,[Convert]::FromBase64String($Invite.joinKey))
        $proc=Open-MemberLink $Invite $Dir 'join'
        $req=[Net.HttpWebRequest]::Create('http://127.0.0.1:'+$Invite.localPort+'/v1/activate')
        $req.Proxy=$null; $req.AllowAutoRedirect=$false; $req.Timeout=45000; $req.ReadWriteTimeout=45000
        $req.Method='POST';$req.ContentType='application/json';$req.ContentLength=$bytes.Length
        $stream=$req.GetRequestStream()
        try {$stream.Write($bytes,0,$bytes.Length)} finally {$stream.Dispose()}
        try {$reply=$req.GetResponse()} catch {throw 'invite_rejected'}
        try {if ([int]$reply.StatusCode -ne 200) {throw 'invite_rejected'}} finally {$reply.Dispose()}
    } finally {
        if ($proc -and -not $proc.HasExited) {$proc.Kill();$proc.WaitForExit()}
        if (Test-Path -LiteralPath $key) {[IO.File]::Delete($key)}
    }
    return [pscustomobject]@{token=$secret;userId=$Invite.userId;storageNamespace=$Invite.storageNamespace;localPort=$Invite.localPort}
}

function Start-InstalledMember([string]$HomeDir) {
    $ErrorActionPreference='Stop'
    $Link=$null
    try {
        $profilePath=Join-Path $HomeDir 'profile'
        $dataPath=Join-Path $HomeDir 'data'
        $dir=Join-Path $profilePath 'member-private'
        $exe=Join-Path $HomeDir 'app\Zotero_win-x64\zotero.exe'
        foreach($path in @($HomeDir,$profilePath,$dataPath,$dir,(Join-Path $dir 'known_hosts'),(Join-Path $dir 'device'))) {
            if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {throw 'unsafe_root'}
        }
        if (-not (Get-Acl -LiteralPath $HomeDir).AreAccessRulesProtected) { throw 'private_root_required' }
        $settings=Get-Content -LiteralPath (Join-Path $profilePath 'group-cloud-sync.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        $marker=Get-Content -LiteralPath (Join-Path $dataPath '.zgcs-isolated.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        $pkg=Get-Content -LiteralPath (Join-Path $HomeDir 'tools\package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($settings.profileId -ne $marker.profileId -or $marker.profileDir -ne $profilePath -or $settings.dataDir -ne $dataPath) {throw 'isolation_marker_mismatch'}
        if ((Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $profilePath 'extensions\paperbridge@local.research.xpi')).Hash.ToLowerInvariant() -cne $pkg.xpiSHA256) {throw 'xpi_hash_mismatch'}
        $r=$settings.relay
        foreach ($k in @('localPort','remotePort','sshPort')) {
            if (($r.$k -isnot [int] -and $r.$k -isnot [long]) -or $r.$k -lt 1 -or $r.$k -gt 65535) {throw 'invalid_install'}
        }
        if ($r.host -isnot [string] -or $r.host -cnotmatch '\A[0-9]{1,3}(\.[0-9]{1,3}){3}\z' -or
            $settings.endpoint -cne ('http://127.0.0.1:'+$r.localPort+'/') -or
            $r.hostKey -cnotmatch '\Assh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}\z' -or
            (Get-Content -LiteralPath (Join-Path $dir 'known_hosts') -Raw).Trim() -cne ('paperbridge-member '+$r.hostKey)) {throw 'invalid_install'}
        $Link=Open-MemberLink $r $dir 'device'
        # The signed launcher may hand off to a second Zotero process.
        # Follow only the main process for this exact profile.
        $profileArg='-profile "'+$profilePath+'"'
        $watch=[regex]::Escape($profilePath)+'(?:"|\s|$)'
        $find={
            @(Get-CimInstance Win32_Process -Filter "Name='zotero.exe'" -ErrorAction Stop | Where-Object {
                $_.CommandLine -match $watch -and $_.CommandLine -notmatch '-contentproc'
            }).Count
        }
        if ((& $find) -gt 0) {throw 'member_port_busy'}
        $child=Start-Process -FilePath $exe -ArgumentList ('-no-remote '+$profileArg) -PassThru
        $seen=$false
        $miss=0
        for (;;) {
            Start-Sleep -Milliseconds 1500
            if ((& $find) -gt 0) {$seen=$true;$miss=0}
            else {
                $miss++
                if ($seen -and $miss -ge 2) {break}
                if (-not $seen -and $miss -ge 20) {throw 'client_not_started'}
            }
            if ($Link.HasExited) {
                try { $Link=Open-MemberLink $r $dir 'device' }
                catch { if ($_.Exception.Message -eq 'member_port_busy') { throw }; Start-Sleep -Seconds 10 }
            }
        }
    } catch {
        $reason=$_.Exception.Message
        if ($reason -cnotmatch '\A[a-z_]+\z') {$reason='member_connection'}
        Write-Host ('['+$reason+'] 请检查网络及是否已打开该实例。若设备被撤销，请联系管理员。')
        exit 1
    } finally {
        if ($Link -and -not $Link.HasExited) {$Link.Kill();$Link.WaitForExit()}
    }
}

function Install-MemberLauncher([string]$HomeDir) {
    $dst=Join-Path $HomeDir 'tools'
    New-Item -ItemType Directory -Path $dst | Out-Null
    foreach ($name in @('Member-Invite.ps1','package.json')) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination (Join-Path $dst $name)
    }
    $start='$ErrorActionPreference="Stop"' + [Environment]::NewLine + '. (Join-Path $PSScriptRoot "Member-Invite.ps1")' + [Environment]::NewLine + 'Start-InstalledMember (Split-Path -Parent $PSScriptRoot)'
    [IO.File]::WriteAllText((Join-Path $dst 'Start-Member.ps1'), $start, [Text.Encoding]::UTF8)
    $cmd='@echo off'+[Environment]::NewLine+'powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0tools\Start-Member.ps1"'+[Environment]::NewLine+'if errorlevel 1 pause'+[Environment]::NewLine
    [IO.File]::WriteAllText((Join-Path $HomeDir 'Start-PaperBridge.cmd'),$cmd,[Text.Encoding]::ASCII)
}
