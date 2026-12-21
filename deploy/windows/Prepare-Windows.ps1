param(
    [string]$Root = (Join-Path $env:LOCALAPPDATA 'PaperBridge-Test'),
    [string]$ZoteroArchive,
    [switch]$Quiet
)
$ErrorActionPreference = 'Stop'
function Save-Json($Path, $Value) {
    [IO.File]::WriteAllText($Path, ($Value | ConvertTo-Json -Depth 10), (New-Object Text.UTF8Encoding($false)))
}
try {
    if ($env:OS -ne 'Windows_NT' -or -not [Environment]::Is64BitOperatingSystem) { throw 'windows_x64_required' }
    if (-not [IO.Path]::IsPathRooted($Root) -or $Root -notmatch '\A[A-Za-z]:\\') { throw 'local_root_required' }
    $Root = [IO.Path]::GetFullPath($Root)
    if (Test-Path -LiteralPath $Root) { throw 'new_root_required' }
    $package = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'package.json') -Raw | ConvertFrom-Json
    if ($package.version -cnotmatch '\A\d+\.\d+\.\d+\z' -or
        $package.zoteroURL -cne 'https://download.zotero.org/client/release/10.0.11/Zotero-10.0.11_win-x64.zip' -or
        $package.zoteroSHA256 -cne '5b2c40f7a4ef2d7c5d922e5ad494555756c79cc29d31ad698374fb0e7e9fd728' -or
        $package.zoteroBuildID -cne '20261216210303') { throw 'invalid_package' }
    $xpi = Join-Path $PSScriptRoot ('PaperBridge-' + $package.version + '.xpi')
    if (-not (Test-Path -LiteralPath $xpi -PathType Leaf)) { throw 'xpi_missing' }
    if ((Get-FileHash -LiteralPath $xpi -Algorithm SHA256).Hash.ToLowerInvariant() -ne $package.xpiSHA256) { throw 'xpi_hash_mismatch' }
    if (-not $ZoteroArchive) {
        $ZoteroArchive = Join-Path $PSScriptRoot 'Zotero-10.0.11_win-x64.zip'
        if (-not (Test-Path -LiteralPath $ZoteroArchive)) {
            Write-Host 'Downloading the pinned official Zotero Windows ZIP...'
            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
            Invoke-WebRequest -UseBasicParsing -Uri $package.zoteroURL -OutFile ($ZoteroArchive + '.part')
            Move-Item -LiteralPath ($ZoteroArchive + '.part') -Destination $ZoteroArchive
        }
    }
    if ((Get-FileHash -LiteralPath $ZoteroArchive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $package.zoteroSHA256) { throw 'zotero_hash_mismatch' }
    New-Item -ItemType Directory -Path $Root | Out-Null
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl.SetOwner($identity)
    foreach ($sid in @($identity, (New-Object Security.Principal.SecurityIdentifier('S-1-5-18')))) {
        $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
        $acl.AddAccessRule($rule)
    }
    Set-Acl -LiteralPath $Root -AclObject $acl
    $app = Join-Path $Root 'app'; $profile = Join-Path $Root 'profile'; $data = Join-Path $Root 'data'
    foreach ($dir in @($app, $profile, $data, (Join-Path $profile 'extensions'))) { New-Item -ItemType Directory -Path $dir | Out-Null }
    Expand-Archive -LiteralPath $ZoteroArchive -DestinationPath $app
    $exe = Join-Path $app 'Zotero_win-x64\zotero.exe'
    $ini = Get-Content -LiteralPath (Join-Path $app 'Zotero_win-x64\app\application.ini') -Raw
    if ($ini -notmatch '(?m)^Version=10\.0\.11\r?$' -or $ini -notmatch '(?m)^BuildID=20261216210303\r?$') { throw 'unsupported_build' }
    $signature = Get-AuthenticodeSignature -LiteralPath $exe
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Corporation for Digital Scholarship') { throw 'vendor_signature_unverified' }
    Copy-Item -LiteralPath $xpi -Destination (Join-Path $profile 'extensions\paperbridge@local.research.xpi')
    $profileId = [Guid]::NewGuid().ToString()
    Save-Json (Join-Path $data '.zgcs-isolated.json') @{profileId=$profileId;profileDir=$profile}
    $prefs = [ordered]@{
        'extensions.zotero.useDataDir'=$true
        'extensions.zotero.dataDir'=$data
        'extensions.zotero.sync.storage.groups.enabled'=$false
        'extensions.zotero.sync.autoSync'=$true
        'extensions.autoDisableScopes'=0
        'extensions.startupScanScopes'=1
    }
    $text = "// Dedicated PaperBridge isolated profile.`r`n"
    foreach ($name in $prefs.Keys) { $text += 'user_pref(' + (ConvertTo-Json $name -Compress) + ', ' + (ConvertTo-Json $prefs[$name] -Compress) + ");`r`n" }
    [IO.File]::WriteAllText((Join-Path $profile 'user.js'), $text, (New-Object Text.UTF8Encoding($false)))
    Save-Json (Join-Path $Root 'paperbridge-install.json') @{schemaVersion=1;profileId=$profileId;profileDir=$profile;dataDir=$data;exe=$exe;version=$package.version}
    $launcher = '@echo off' + "`r`n" + 'start "PaperBridge" "%~dp0app\Zotero_win-x64\zotero.exe" -no-remote -profile "%~dp0profile"' + "`r`n"
    [IO.File]::WriteAllText((Join-Path $Root 'Start-PaperBridge.cmd'), $launcher, [Text.Encoding]::ASCII)
    Save-Json (Join-Path $Root 'preflight-report.json') @{schemaVersion=1;windowsVersion=[Environment]::OSVersion.VersionString;is64BitOS=[Environment]::Is64BitOperatingSystem;zoteroVersion='10.0.11';buildId='20261216210303';vendorSignature='Valid';profileIsolated=$true;groupFileSyncDisabled=$true;pluginConfigured=$false}
    if ($Quiet) { return }
    Write-Host '[prepared] The isolated profile is ready. Service connection is not configured yet.'
    Write-Host ('Folder: ' + $Root)
    Write-Host 'Open Start-PaperBridge.cmd, sign in to your test account, keep group file sync off, and sync metadata once.'
} catch {
    $code = $_.Exception.Message
    if ($code -notmatch '\A[a-z_]+\z') { $code = 'setup_failed' }
    Write-Host ('[' + $code + '] No existing profile was overwritten. Keep any partial folder for diagnosis.')
    exit 1
}
