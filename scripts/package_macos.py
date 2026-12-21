"""Assemble the portable macOS setup bundle without desktop data or accounts."""
import hashlib
import json
from pathlib import Path
import zipfile

REPO = Path(__file__).resolve().parent.parent
DIST = REPO / "dist"
VERSION = json.loads((REPO / "plugin/manifest.json").read_text())["version"]
XPI = DIST / ("PaperBridge-" + VERSION + ".xpi")
files = {
    "Setup-PaperBridge.command": (REPO / "deploy/macos/Setup-PaperBridge.command").read_bytes(),
    "README.md": (REPO / "deploy/macos/Setup.md").read_bytes(),
    "scripts/member_setup.py": (REPO / "scripts/member_setup.py").read_bytes(),
    "scripts/setup_macos.py": (REPO / "scripts/setup_macos.py").read_bytes(),
    "scripts/provision_profile.py": (REPO / "scripts/provision_profile.py").read_bytes(),
    XPI.name: XPI.read_bytes(),
    "package.json": (json.dumps({"version": VERSION, "xpiSHA256": hashlib.sha256(XPI.read_bytes()).hexdigest()},
                                indent=2) + "\n").encode(),
}
with zipfile.ZipFile(XPI) as addon:
    if json.loads(addon.read("manifest.json"))["version"] != VERSION:
        raise SystemExit("XPI version mismatch")
target = DIST / ("PaperBridge-macOS-" + VERSION + ".zip")
tmp = target.with_suffix(".zip.tmp")
with zipfile.ZipFile(tmp, "w") as bundle:
    for name, data in sorted(files.items()):
        info = zipfile.ZipInfo(name, (2026, 11, 3, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = (0o100755 if name.endswith(".command") else 0o100644) << 16
        bundle.writestr(info, data)
tmp.replace(target)
Path(str(target) + ".sha256").write_text(hashlib.sha256(target.read_bytes()).hexdigest() + "  " + target.name + "\n")
print(target)
