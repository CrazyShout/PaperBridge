"""Assemble the portable Windows setup bundle without desktop data or accounts."""
import hashlib
import json
from pathlib import Path
import zipfile

REPO = Path(__file__).resolve().parent.parent
DIST = REPO / "dist"
VERSION = json.loads((REPO / "plugin/manifest.json").read_text())["version"]
XPI = DIST / ("PaperBridge-" + VERSION + ".xpi")
PACKAGE = {
    "version": VERSION,
    "xpiSHA256": hashlib.sha256(XPI.read_bytes()).hexdigest(),
    "zoteroURL": "https://download.zotero.org/client/release/10.0.11/Zotero-10.0.11_win-x64.zip",
    "zoteroSHA256": "5b2c40f7a4ef2d7c5d922e5ad494555756c79cc29d31ad698374fb0e7e9fd728",
    "zoteroBuildID": "20261216210303",
}
files = {
    name: (REPO / "deploy/windows" / name).read_bytes()
    for name in ("Setup-PaperBridge.cmd", "Prepare-Windows.cmd", "Prepare-Windows.ps1", "Connect-Windows.ps1", "Member-Invite.ps1")
}
files.update({
    "README.md": (REPO / "docs/windows-p4.md").read_bytes(),
    XPI.name: XPI.read_bytes(),
    "package.json": (json.dumps(PACKAGE, indent=2) + "\n").encode(),
})
with zipfile.ZipFile(XPI) as addon:
    if json.loads(addon.read("manifest.json"))["version"] != VERSION:
        raise SystemExit("XPI version mismatch")
target = DIST / ("PaperBridge-Windows-" + VERSION + ".zip")
tmp = target.with_suffix(".zip.tmp")
with zipfile.ZipFile(tmp, "w") as bundle:
    for name, data in sorted(files.items()):
        info = zipfile.ZipInfo(name, (2026, 11, 3, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = 0o100644 << 16
        bundle.writestr(info, data)
tmp.replace(target)
Path(str(target) + ".sha256").write_text(hashlib.sha256(target.read_bytes()).hexdigest() + "  " + target.name + "\n")
print(target)
