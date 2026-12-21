"""Interactive Microsoft authorization for the isolated personal OneDrive pilot."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import uuid

SUPPORTED = {
    'darwin': ('rclone', '51a57a38e5f45fab1ab3e0b90f97674b3d66180719bc89018ace9b99d78761f5'),
    'win32': ('rclone.exe', 'a85e45ea173c71fba29698c784a2af6173a3baafc522e67b409c3de6c4ad80c7'),
}
SCOPES = 'Files.ReadWrite offline_access'


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(path):
    with path.open('rb') as inp:
        out = hashlib.sha256()
        for block in iter(lambda: inp.read(1048576), b''):
            out.update(block)
        return out.hexdigest()


def locate(root, binary=None, platform=sys.platform):
    require(platform in SUPPORTED, 'platform')
    name, expected = SUPPORTED[platform]
    require(root.is_absolute() and root.resolve(strict=True) == root, 'unsafe_path')
    p = root / 'profile'
    data = root / 'data'
    paths = [p, data, p / 'group-cloud-sync.json', data / '.zgcs-isolated.json']
    require(all(x.resolve(strict=True) == x for x in paths), 'unsafe_path')
    config, marker = [json.loads(x.read_bytes()) for x in paths[-2:]]
    d = config.get('oneDrive')
    require(isinstance(d, dict) and not d.get('clientId') and d.get('tenant') in ('common', 'consumers')
            and not config.get('endpoint') and not config.get('sessionToken')
            and marker.get('profileId') == config.get('profileId') and marker.get('profileDir') == str(p)
            and config.get('dataDir') == str(data) and len(config['groupIds']) == 1
            and re.fullmatch(r'od-[a-zA-Z0-9_-]{5,59}', config['storageNamespace']), 'profile_mismatch')
    require(not (data / 'group-cloud-sync' / 'onedrive-folder.json').exists(), 'already_bound_to_graph')
    tools = p / 'paperbridge-tools'
    tools.mkdir(mode=0o700, exist_ok=True)
    require(tools.resolve(strict=True) == tools, 'unsafe_path')
    if os.name == 'posix':
        for folder in (root, p, tools):
            st = folder.stat()
            require(st.st_uid == os.getuid() and not st.st_mode & 0o077, 'private_profile_required')
    exe = tools / name
    if binary and not exe.exists():
        require(binary.is_file() and not binary.is_symlink() and digest(binary) == expected, 'wrong_binary')
        with binary.open('rb') as src, exe.open('xb') as dst:
            shutil.copyfileobj(src, dst)
        if os.name == 'posix':
            exe.chmod(0o700)
    require(exe.is_file() and exe.resolve(strict=True) == exe and digest(exe) == expected, 'wrong_binary')
    cfg = tools / 'pb.conf'
    require(not cfg.is_symlink() and cfg.resolve() == cfg, 'unsafe_path')
    return p, config, exe, cfg


def invoke(exe, cfg, args, wait=100):
    # Never copy OAuth data into logs. The OAuth callback is handled by rclone on this device.
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith('RCLONE_')}
    r = subprocess.run([str(exe), '--config', str(cfg), '--retries', '1', '--low-level-retries', '2',
                        '--contimeout', '15s', '--timeout', '55s', *args],
                       cwd=exe.parent, env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=wait)
    if r.returncode:
        match = re.search(rb'AADSTS\d+|invalid_scope|invalid_grant|access_denied|address already in use', r.stderr)
        raise ValueError(match.group().decode().replace(' ', '_') if match else 'rclone_failed')
    return r.stdout


def folder_id(exe, cfg, name):
    entries = json.loads(invoke(exe, cfg, ['lsjson', 'pb:', '--dirs-only', '--include', '/' + name + '/',
                                          '--no-mimetype', '--no-modtime']))
    if entries == []:
        return None
    require(isinstance(entries, list) and len(entries) == 1, 'unexpected_folder')
    entry = entries[0]
    fid = entry.get('ID', '')
    require(entry.get('Name') == entry.get('Path') == name and entry.get('IsDir') is True
            and re.fullmatch('[a-zA-Z0-9!._-]{1,256}#[a-zA-Z0-9!._-]{1,256}', fid)
            and all(part not in ('.', '..') for part in fid.split('#')), 'unexpected_folder')
    return fid


def choose_personal(reply):
    opt = reply.get('Option') or {}
    require(not reply.get('Error') and opt.get('Name') == 'config_driveid'
            and reply.get('State') == 'driveid_final', 'drive_discovery_failed')
    choices = [item.get('Value') for item in opt.get('Examples', [])
               if item.get('Help', '').strip().casefold() == 'onedrive (personal)']
    require(len(choices) == 1 and isinstance(choices[0], str)
            and re.fullmatch(r'[A-Za-z0-9!._-]{1,256}', choices[0])
            and not choices[0].startswith('-') and choices[0] not in ('.', '..'), 'no_unique_personal_drive')
    return choices[0]


def finish_personal(exe, temp, reply):
    # Graph may list several personal storage areas. The first need not be the user's OneDrive.
    selected = choose_personal(reply)
    confirm = json.loads(invoke(exe, temp, ['config', 'update', 'pb', '--continue', '--state',
                                            'driveid_final', '--result', selected]))
    require(not confirm.get('Error') and (confirm.get('Option') or {}).get('Name') == 'config_drive_ok'
            and confirm.get('State') == 'driveid_final_end', 'drive_confirmation_failed')
    done = json.loads(invoke(exe, temp, ['config', 'update', 'pb', '--continue', '--state',
                                         'driveid_final_end', '--result', 'true']))
    require(not done.get('Error') and not done.get('State'), 'drive_confirmation_failed')


def apply(args):
    p, config, exe, cfg = locate(args.root, args.binary)
    drive = config['oneDrive']
    if args.check:
        print('PaperBridge / rclone v1.76.1 OK')
        return
    if args.authorize:
        require(not cfg.exists() or args.renew, 'already_authorized')
        with socket.socket() as sock:
            require(sock.connect_ex(('127.0.0.1', 53682)) != 0, 'authorization_in_progress')
        temp = cfg.with_name('login-' + uuid.uuid4().hex + '.conf')
        print('Please sign in to your personal Microsoft account in the browser.')
        print('rclone requests file read/write and offline access. Access can include other files.', flush=True)
        try:
            reply = json.loads(invoke(exe, temp, ['config', 'create', 'pb', 'onedrive', 'tenant', 'consumers',
                               'access_scopes', SCOPES, 'config_is_local', 'true', 'config_type', 'onedrive',
                               '--non-interactive'], wait=900))
            finish_personal(exe, temp, reply)
            remaining = json.loads(invoke(exe, temp, ['about', 'pb:', '--json'])).get('free')
            require(isinstance(remaining, int), 'quota_unavailable')
            if drive.get('cliFolder'):
                name = 'PaperBridge-' + config['storageNamespace']
                require(folder_id(exe, temp, name) == drive['cliFolder'], 'wrong_account')
            require(not cfg.exists() or args.renew, 'already_authorized')
            temp.replace(cfg)
        finally:
            for residue in [temp, temp.with_name(temp.name + '.old')]:
                if residue.is_file() and not residue.is_symlink():
                    residue.unlink()
        print('Microsoft authorization succeeded. Credentials saved on this device only.')
        return
    require(cfg.is_file(), 'authorization_required')
    require(not drive.get('cliFolder'), 'already_bound')
    name = 'PaperBridge-' + config['storageNamespace']
    fid = folder_id(exe, cfg, name)
    if args.create:
        require(not fid, 'folder_already_exists')
        invoke(exe, cfg, ['mkdir', 'pb:' + name])
        fid = folder_id(exe, cfg, name)
    require(fid, 'folder_not_found')
    stamp = hashlib.sha256(fid.encode()).hexdigest()
    require(args.create or stamp == args.join, 'different_folder')
    entries = json.loads(invoke(exe, cfg, ['lsjson', 'pb:', '--onedrive-root-folder-id', fid,
                                           '--no-mimetype', '--no-modtime']))
    allowed = {config['groupIds'][0] + '-' + k + '.pdf': pin['sizeBytes'] for k, pin in drive['papers'].items()}
    require(isinstance(entries, list) and all(e.get('Name') in allowed and not e['IsDir'] and
            e.get('Size') == allowed[e['Name']] for e in entries), 'unexpected_contents')
    state = Path(config['dataDir']) / 'group-cloud-sync' / 'state.json'
    if state.exists():
        rows = json.loads(state.read_bytes())
        require(not rows.get('manifests') and not rows.get('tasks'), 'use_new_profile')
    target = p / 'group-cloud-sync.json'
    require(json.loads(target.read_bytes()) == config, 'config_changed')
    drive.update(tenant='consumers', cliFolder=fid)
    temp = target.with_name('bind-' + uuid.uuid4().hex + '.tmp')
    with temp.open('x', encoding='utf-8') as stream:
        json.dump(config, stream, indent=2)
    temp.replace(target)
    print('Bound to the private folder. Folder fingerprint:', stamp)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', required=True, type=Path)
    parser.add_argument('--binary', type=Path, help='Unpacked official rclone v1.76.1 executable')
    parser.add_argument('--renew', action='store_true', help='Replace the previous authorization after validation')
    action = parser.add_mutually_exclusive_group(required=True)
    for option in ['check', 'authorize', 'create']:
        action.add_argument('--' + option, action='store_true')
    action.add_argument('--join', metavar='FOLDER_FINGERPRINT')
    args = parser.parse_args()
    try:
        apply(args)
    except (Exception, KeyboardInterrupt) as err:
        code = str(err) if type(err) is ValueError and re.fullmatch(r'[a-z_A-Z0-9]{1,50}', str(err)) else type(err).__name__
        raise SystemExit('PaperBridge [' + code + ']') from None


if __name__ == '__main__':
    main()
