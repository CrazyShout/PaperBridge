"""Signed-out native OneDrive control. Simulated Graph in memory, no real OAuth or provider traffic."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import uuid
import zipfile
from native_smoke import REPO
from provision_onedrive import settings
from provision_profile import create_profile


def run(executable, scratch, papers):
    if not 1 <= len(papers) <= 30:
        raise ValueError("Specify one to thirty local PDFs")
    root = Path(tempfile.mkdtemp(prefix='paperbridge-smoke-od-', dir=scratch.resolve(strict=True)))
    if any(part in str(root).lower() for part in ('onedrive', 'dropbox', 'google drive')):
        raise ValueError('Choose a local scratch path outside sync directories')
    fixtures = root / 'fixtures'
    fixtures.mkdir()
    pins = {}
    for i, f in enumerate(papers):
        key = 'PTEST' + ''.join('ABCDEFGH'[(i >> shift) & 7] for shift in (6, 3, 0))
        if not f.is_file() or f.is_symlink() or f.stat().st_size > 67108864:
            raise ValueError('Invalid source')
        target = fixtures / (key + '.pdf')
        shutil.copyfile(f, target)
        data = target.read_bytes()
        if not data.startswith(b'%PDF-'):
            raise ValueError('Invalid PDF')
        pins[key] = dict(parentItemKey=None, sha256=hashlib.sha256(data).hexdigest(), sizeBytes=len(data))
    cfg = settings('900001', dict(namespace='od-simulator', groupId='999000001', papers=pins), str(uuid.uuid4()))
    xpi = REPO / 'dist' / ('PaperBridge-' + json.loads((REPO / 'package.json').read_bytes())['version'] + '.xpi')
    with zipfile.ZipFile(xpi) as source, zipfile.ZipFile(root/'control.xpi', 'w') as dest:
        for name in source.namelist():
            dest.writestr(name, source.read(name) if name != 'bootstrap.js' else (REPO/'tests/native-host.js').read_bytes())
        dest.writestr('native-smoke.js', (REPO/'tests/native-onedrive.js').read_bytes())
    # The native host checks the name of the profile's immediate parent.
    isolated = root / ('paperbridge-smoke-od-' + uuid.uuid4().hex)
    profile = create_profile(isolated, root/'control.xpi', cfg)
    with (profile/'user.js').open('a') as f:
        for name in ['sync.autoSync', 'sync.storage.enabled', 'firstRun2', 'httpServer.enabled', 'automaticScraperUpdates']:
            f.write('user_pref("extensions.zotero.' + name + '", false);\n')
        for platform in ('MacWord', 'WinWord', 'OpenOffice'):
            f.write('user_pref("extensions.zotero' + platform + 'Integration.skipInstallation", true);\n')
    (profile/'native-fixtures.json').write_text(json.dumps(dict(
        profile=str(profile), data=str(isolated/'data'), root=str(fixtures), expectedPages={})))
    with (root/'native.log').open('wb') as log:
        subprocess.run([str(executable), '-no-remote', '-profile', str(profile)],
                       stdout=log, stderr=subprocess.STDOUT, cwd=executable.parent, timeout=160, check=True)
    report = json.loads((profile/'native-report.json').read_bytes())
    if report.get('status') != 'pass' or report.get('actualNetwork') is not False or len(report['rows']) != len(papers):
        raise RuntimeError('OneDrive offline control failed at ' + report.get('stage', 'startup'))
    print('Simulated Graph only. Native PDFs verified:', len(papers))


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--executable', type=Path, required=True)
    parser.add_argument('--scratch', type=Path, required=True)
    parser.add_argument('--pdf', action='append', type=Path)
    args = parser.parse_args()
    run(args.executable.resolve(strict=True), args.scratch, args.pdf or [REPO / 'tests/fixtures/plain.pdf'])
