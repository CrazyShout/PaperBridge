"""Verify exact source provenance, fixtures, checksums and desktop artifact contents."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import stat
import zipfile

from package_source import REPO, check_content, read_tree


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def inspect_archive(file, expected):
    require(file.is_file() and not file.is_symlink(), "Unexpected package path")
    actual = digest(file.read_bytes())
    require(Path(str(file) + ".sha256").read_text() == actual + "  " + file.name + "\n",
            "Mismatched checksum for " + file.name)
    with zipfile.ZipFile(file) as archive:
        names = archive.namelist()
        require(len(names) == len(set(names)) and set(names) == set(expected),
                "Unexpected or duplicate archive entry in " + file.name)
        for member in archive.infolist():
            require(stat.S_ISREG(member.external_attr >> 16) and member.file_size < 8 * 1024 * 1024,
                    "Unexpected type or size in " + file.name)
        contents = {name: archive.read(name) for name in names}
    for name, data in expected.items():
        if data is not None:
            require(contents[name] == data, "Wrong package content for " + name)
    return actual, contents


def verify_docs(tree):
    for name, (_, data) in tree.items():
        if not name.endswith(".md"):
            continue
        body = data.decode()
        for dest in re.findall(r'\[[^\]]+\]\(([^)\s]+)\)', body):
            if dest.startswith(("https://", "http://", "#", "mailto:")):
                continue
            path = PurePosixPath(name).parent / dest.split("#")[0]
            parts = []
            for part in path.parts:
                if part == "..":
                    require(parts, "Documentation link outside source tree")
                    parts.pop()
                else:
                    parts.append(part)
            require("/".join(parts) in tree, "Missing documentation target in " + name + " -> " + dest)


def verify(repo=REPO, bundles_only=False):
    version = json.loads((repo / "package.json").read_bytes())["version"]
    require(re.fullmatch(r"\d+\.\d+\.\d+", version), "Unexpected version")
    lock = json.loads((repo / "package-lock.json").read_bytes())
    node = (repo / ".node-version").read_text().strip()
    require(lock["version"] == lock["packages"][""]["version"] == version, "Lockfile version drift")
    require(lock["packages"][""]["engines"]["node"] == json.loads((repo / "package.json").read_bytes())["engines"]["node"] == node,
            "Node version drift")
    dist = repo / "dist"
    xpi = dist / ("PaperBridge-" + version + ".xpi")
    expected = {k: (repo / "plugin" / k).read_bytes() for k in ("bootstrap.js", "manifest.json", "icon.png")}
    expected.update({"LICENSE": (repo / "LICENSE").read_bytes(), "plugin.js": (repo / "build/addon/plugin.js").read_bytes()})
    xpi_hash, contents = inspect_archive(xpi, expected)
    manifest = json.loads(contents["manifest.json"])
    require(manifest["version"] == version and manifest["name"] == "PaperBridge" and
            manifest["applications"]["zotero"]["id"] == "paperbridge@local.research", "Wrong add-on metadata")
    app = manifest["applications"]["zotero"]
    repo_url = "https://github.com/CrazyShout/PaperBridge"
    require(app["update_url"] == repo_url + "/releases/latest/download/updates.json", "Incorrect update source")
    supported = app["strict_min_version"]
    require(supported == "10.0.11" and app["strict_max_version"] == "11.*", "Unreviewed update range")
    feed = dist / "updates.json"
    require(feed.is_file() and not feed.is_symlink(), "Missing update feed")
    expected_update = {
        "version": version, "update_link": f"{repo_url}/releases/download/v{version}/{xpi.name}",
        "update_hash": "sha256:" + xpi_hash,
        "applications": {"zotero": {"strict_min_version": supported, "strict_max_version": app["strict_max_version"]}},
    }
    require(json.loads(feed.read_bytes()) == {"addons": {app["id"]: {"updates": [expected_update]}}},
            "Update metadata does not match the shipping XPI")
    for name in ("plugin.js", "bootstrap.js"):
        check_content(name, contents[name])
        for marker in (b"runNativeSmoke", b"native-fixtures.json", b"p4-command.json", b"__ZGCS_",
                       b"getAPIClient", b"Zotero-API-Key", b"local-fixture-only", b"mock.sharepoint.com", b"synthetic-access", b"test-bearer"):
            require(marker not in contents[name], "Unexpected test or credential hook in " + name)
    windows = dist / ("PaperBridge-Windows-" + version + ".zip")
    win = {name: (repo / "deploy/windows" / name).read_bytes()
           for name in ("Setup-PaperBridge.cmd", "Prepare-Windows.cmd", "Prepare-Windows.ps1", "Connect-Windows.ps1", "Member-Invite.ps1")}
    win.update({"README.md": (repo / "docs/windows-p4.md").read_bytes(), xpi.name: xpi.read_bytes(), "package.json": None})
    win_hash, contents = inspect_archive(windows, win)
    info = json.loads(contents["package.json"])
    require(info["version"] == version and info["xpiSHA256"] == xpi_hash, "Windows package mismatch")
    for field in ("zoteroURL", "zoteroSHA256", "zoteroBuildID"):
        require(info[field] and info[field] in contents["Prepare-Windows.ps1"].decode(), "Windows installer pin drift")
    require(info["zoteroBuildID"] in (repo / "plugin/src/compatibility.ts").read_text(), "Unhandled Windows build")
    for name, data in contents.items():
        if name != xpi.name:
            check_content(name, data)
    macos = dist / ("PaperBridge-macOS-" + version + ".zip")
    mac = {name: (repo / name).read_bytes() for name in ("scripts/setup_macos.py", "scripts/provision_profile.py", "scripts/member_setup.py")}
    mac.update({"Setup-PaperBridge.command": (repo / "deploy/macos/Setup-PaperBridge.command").read_bytes(),
                "README.md": (repo / "deploy/macos/Setup.md").read_bytes(), xpi.name: xpi.read_bytes(), "package.json": None})
    mac_hash, contents = inspect_archive(macos, mac)
    require(json.loads(contents["package.json"]) == {"version": version, "xpiSHA256": xpi_hash}, "macOS package mismatch")
    with zipfile.ZipFile(macos) as archive:
        require(archive.getinfo("Setup-PaperBridge.command").external_attr >> 16 == 0o100755, "Missing executable launcher")
    for name, data in contents.items():
        if name != xpi.name:
            check_content(name, data)
    direct = dist / ("PaperBridge-OneDrive-" + version + ".zip")
    pilot = {n: (repo / n).read_bytes() for n in
             ("LICENSE", "scripts/provision_profile.py", "scripts/provision_onedrive.py", "scripts/authorize_personal_drive.py")}
    pilot.update({"README.md": (repo / "docs/onedrive.md").read_bytes(), xpi.name: xpi.read_bytes(),
                  "package.json": (json.dumps({"version": version, "xpiSHA256": xpi_hash}, indent=2) + "\n").encode()})
    direct_hash, contents = inspect_archive(direct, pilot)
    for name, data in contents.items():
        if name != xpi.name:
            check_content(name, data)
    dav_zip = dist / ("PaperBridge-WebDAV-" + version + ".zip")
    dav_files = dict(pilot)
    del dav_files["scripts/authorize_personal_drive.py"]
    dav_files["README.md"] = (repo / "docs/webdav.md").read_bytes()
    dav_hash, contents = inspect_archive(dav_zip, dav_files)
    for name, data in contents.items():
        if name != xpi.name:
            check_content(name, data)
    fixtures = repo / "tests/fixtures"
    for entry in json.loads((fixtures / "manifest.json").read_bytes()):
        require(entry["file"] in {"plain.pdf", "embedded.pdf", "different.pdf"}, "Unreviewed PDF")
        data = (fixtures / entry["file"]).read_bytes()
        require(digest(data) == entry["sha256"] and len(data) == entry["sizeBytes"], "Fixture drift")
    summary = {"version": version, "node": node, "sha256": {feed.name: digest(feed.read_bytes()), xpi.name: xpi_hash, windows.name: win_hash, macos.name: mac_hash, direct.name: direct_hash, dav_zip.name: dav_hash}}
    if not bundles_only:
        rev, tree = read_tree(repo)
        verify_docs(tree)
        source = dist / ("PaperBridge-source-" + version + ".zip")
        expected = {"PaperBridge/" + name: data for name, (_, data) in tree.items()}
        summary["sha256"][source.name] = inspect_archive(source, expected)[0]
        with zipfile.ZipFile(source) as archive:
            require(archive.comment == ("PaperBridge source " + rev).encode(), "Wrong source revision")
            for name, (mode, _) in tree.items():
                require(archive.getinfo("PaperBridge/" + name).external_attr >> 16 == mode, "File mode drift")
        summary.update(commit=rev, sourceFiles=len(tree))
    return summary


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundles-only", action="store_true", help="For extracted source without Git metadata")
    args = parser.parse_args()
    print(json.dumps(verify(bundles_only=args.bundles_only), indent=2))
