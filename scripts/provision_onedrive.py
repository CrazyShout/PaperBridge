"""Provision the direct pilot in a new isolated directory. Requires no service."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import zipfile
from provision_profile import create_profile, group_list, REPO

GUID = re.compile(r'[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}', re.I)
KEY = re.compile('[A-Z0-9]{8}')
MAX_BYTES = 64 * 1024 * 1024


def settings(member, spec, client_id='', tenant='common', auto=False):
    if not isinstance(spec, dict) or set(spec) != {'groupId', 'namespace', 'papers'}:
        raise ValueError('invalid_pin_file')
    group_list([spec['groupId']])
    group_list([member])
    if (not isinstance(spec['namespace'], str) or not re.fullmatch('od-[a-zA-Z0-9_-]{5,59}', spec['namespace'])
            or (client_id and not GUID.fullmatch(client_id))
            or (tenant not in ('common', 'consumers', 'organizations') and not GUID.fullmatch(tenant))):
        raise ValueError('invalid_binding')
    pins = validate_pins(spec)
    return dict(expectedUserId=member, groupIds=[spec['groupId']], storageNamespace=spec['namespace'],
                oneDrive=dict(clientId=client_id, tenant=tenant, papers=pins), standardHashes={},
                maxBytes=MAX_BYTES, autoUpload=auto)


def validate_pins(spec):
    pins = spec['papers']
    if not isinstance(pins, dict) or not 1 <= len(pins) <= 1000:
        raise ValueError('invalid_pins')
    for key, pin in pins.items():
        if (not isinstance(key, str) or not KEY.fullmatch(key) or not isinstance(pin, dict)
                or set(pin) != {'parentItemKey', 'sha256', 'sizeBytes'}
                or (pin['parentItemKey'] is not None and
                    (not isinstance(pin['parentItemKey'], str) or not KEY.fullmatch(pin['parentItemKey'])))
                or type(pin['sizeBytes']) is not int or not 8 <= pin['sizeBytes'] <= MAX_BYTES
                or not isinstance(pin['sha256'], str) or not re.fullmatch('[0-9a-f]{64}', pin['sha256'])):
            raise ValueError('invalid_pin')
    return pins


def webdav_settings(member, spec, owner=False, auto=False):
    if not isinstance(spec, dict) or set(spec) != {'groupId', 'namespace', 'folder', 'papers'}:
        raise ValueError('invalid_pin_file')
    group_list([spec['groupId']])
    group_list([member])
    if (not isinstance(spec['namespace'], str) or not re.fullmatch('dav-[a-f0-9]{32}', spec['namespace'])
            or not isinstance(spec['folder'], str)
            or not re.fullmatch('[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}', spec['folder'])
            or type(owner) is not bool or type(auto) is not bool):
        raise ValueError('invalid_binding')
    return dict(expectedUserId=member, groupIds=[spec['groupId']], storageNamespace=spec['namespace'],
                webDAV=dict(folder=spec['folder'], owner=owner, papers=validate_pins(spec)), standardHashes={},
                maxBytes=MAX_BYTES, autoUpload=auto)


def provision_direct(root, xpi, fields):
    if not root.is_absolute() or root.exists() or root.is_symlink():
        raise ValueError('new_local_root_required')
    root = root.resolve()
    if any(n in str(root).lower() for n in ('onedrive', 'dropbox', 'google drive', 'mobile documents', 'nutstore', 'jianguoyun', '坚果云')):
        raise ValueError('choose_unsynced_directory')
    if not xpi.is_file() or xpi.is_symlink():
        raise ValueError('build_xpi_first')
    package = json.loads((REPO / 'package.json').read_bytes())
    with zipfile.ZipFile(xpi) as z:
        manifest = json.loads(z.read('manifest.json'))
        if (manifest['applications']['zotero']['id'] != 'paperbridge@local.research'
                or manifest['version'] != package['version'] or 'plugin.js' not in z.namelist()):
            raise ValueError('wrong_addon')
    digest = hashlib.sha256(xpi.read_bytes()).hexdigest()
    if package.get('xpiSHA256') and package['xpiSHA256'] != digest:
        raise ValueError('wrong_addon')
    if os.name == 'nt':
        import subprocess
        root.mkdir(parents=True, exist_ok=False)
        subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', """
$ErrorActionPreference = 'Stop'
$acl = New-Object Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true, $false)
$uid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl.SetOwner($uid)
foreach ($sid in @($uid, (New-Object Security.Principal.SecurityIdentifier('S-1-5-18')))) {
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid,
        'FullControl','ContainerInherit,ObjectInherit','None','Allow')))
}
Set-Acl -LiteralPath $env:PAPERBRIDGE_PRIVATE_ROOT -AclObject $acl
if (-not (Get-Acl -LiteralPath $env:PAPERBRIDGE_PRIVATE_ROOT).AreAccessRulesProtected) {throw 'ACL'}
"""], env={**os.environ, 'PAPERBRIDGE_PRIVATE_ROOT': str(root)}, check=True)
    return create_profile(root, xpi, fields)


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--pins', type=Path, required=True)
    parser.add_argument('--member', required=True, help='Zotero numeric user ID')
    parser.add_argument('--client-id', default='', help='Public application ID. May also be set from the menu.')
    parser.add_argument('--tenant', default='common')
    parser.add_argument('--webdav', action='store_true', help='Use native Nutstore WebDAV with a dedicated shared folder')
    parser.add_argument('--owner', action='store_true', help='Initialize the shared folder on the first device only')
    parser.add_argument('--auto', action='store_true')
    version = json.loads((REPO / 'package.json').read_bytes())['version']
    package = 'PaperBridge-' + version + '.xpi'
    parser.add_argument('--xpi', type=Path, default=REPO / package if (REPO / package).exists() else REPO / 'dist' / package)
    args = parser.parse_args()
    try:
        if args.pins.stat().st_size > 524288:
            raise ValueError('invalid_pin_file')
        spec = json.loads(args.pins.read_bytes())
        if args.webdav:
            if args.client_id or args.tenant != 'common':
                raise ValueError('invalid_binding')
            fields = webdav_settings(args.member, spec, args.owner, args.auto)
        else:
            if args.owner:
                raise ValueError('invalid_binding')
            fields = settings(args.member, spec, args.client_id, args.tenant, args.auto)
        profile = provision_direct(args.root, args.xpi, fields)
    except Exception as e:
        code = str(e) if type(e) is ValueError and re.fullmatch('[a-z_]+', str(e)) else type(e).__name__
        raise SystemExit('Setup failed [' + code + ']') from None
    print('New isolated profile:', profile)
    print('Start Zotero with -no-remote -profile and this path. Sign in to the matching Zotero account.')
    action = 'connect to Nutstore WebDAV' if args.webdav else 'sign in to Microsoft'
    print('Sync the private group, restart this profile and use Tools > PaperBridge to ' + action + '.')
