"""A direct-mode kit. Never include accounts, credentials or a group-specific list."""
from pathlib import Path
import sys
import hashlib
import json
import zipfile

repo = Path(__file__).resolve().parents[1]
dist = repo / 'dist'
if sys.argv[1:] not in ([], ['--webdav']):
    raise SystemExit('Only --webdav is supported')
webdav = '--webdav' in sys.argv
version = json.loads((repo / 'package.json').read_bytes())['version']
xpi = dist / ('PaperBridge-' + version + '.xpi')
package = {'version': version, 'xpiSHA256': hashlib.sha256(xpi.read_bytes()).hexdigest()}
files = {
    xpi.name: xpi.read_bytes(),
    'README.md': (repo / 'docs/onedrive.md').read_bytes(),
    'LICENSE': (repo / 'LICENSE').read_bytes(),
    'package.json': (json.dumps(package, indent=2) + '\n').encode(),
    'scripts/provision_profile.py': (repo / 'scripts/provision_profile.py').read_bytes(),
    'scripts/authorize_personal_drive.py': (repo / 'scripts/authorize_personal_drive.py').read_bytes(),
    'scripts/provision_onedrive.py': (repo / 'scripts/provision_onedrive.py').read_bytes(),
}
if webdav:
    del files['scripts/authorize_personal_drive.py']
    files['README.md'] = (repo / 'docs/webdav.md').read_bytes()
provider = 'WebDAV' if webdav else 'OneDrive'
target = dist / ('PaperBridge-' + provider + '-' + version + '.zip')
tmp = target.with_suffix('.zip.tmp')
with zipfile.ZipFile(tmp, 'w') as bundle:
    for name, data in sorted(files.items()):
        info = zipfile.ZipInfo(name, (2026, 12, 20, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = 0o100644 << 16
        bundle.writestr(info, data)
tmp.replace(target)
Path(str(target) + '.sha256').write_text(hashlib.sha256(target.read_bytes()).hexdigest() + '  ' + target.name + '\n')
print(target)
