from pathlib import Path
import zipfile, json
root = Path(__file__).resolve().parent.parent
version = json.loads((root / 'plugin/manifest.json').read_text())['version']
files = ['LICENSE', 'bootstrap.js', 'icon.png', 'manifest.json', 'plugin.js']
target = root / f'dist/PaperBridge-{version}.xpi'
tmp = target.with_suffix('.xpi.tmp')
with zipfile.ZipFile(tmp, 'w', compression=zipfile.ZIP_DEFLATED) as z:
    for name in files:
        p = root / 'build/addon' / name
        if not p.is_file() or p.is_symlink():
            raise SystemExit('Unexpected package file type')
        data = p.read_bytes()
        if name.endswith('.js') and any(label in data for label in [b'__ZGCS_', b'runNativeSmoke', b'p4-command.json', b'getAPIClient', b'native-fixtures.json', b'Zotero-API-Key']):
            raise SystemExit('Test instrumentation in production add-on')
        info = zipfile.ZipInfo(p.name, (2026, 10, 31, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = 0o100644 << 16
        z.writestr(info, data)
tmp.replace(target)
