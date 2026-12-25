"""Merge owner-exported settings locally. Never contact a service or publish the output."""
import argparse
import io
import json
import os
from pathlib import Path
import subprocess
import zipfile

ROOT = Path(__file__).resolve().parents[1]
FILES = {"manifest.json", "plugin.js", "bootstrap.js", "LICENSE", "icon.png"}


def profile(path):
    if path.suffix != ".paperbridge" or not path.is_file() or path.is_symlink():
        raise ValueError("Select a regular server settings file")
    with path.open("rb") as stream:
        raw = stream.read(16385)
    if len(raw) > 16384:
        raise ValueError("Settings file too large")
    return json.loads(raw)


def catalog(paths):
    if not 1 <= len(paths) <= 16:
        raise ValueError("Choose one to sixteen settings files")
    # Reuse the exact desktop validator for every group. Inputs never enter command arguments.
    src = """
import { checkDirectory } from './plugin/src/invitation.ts';
import { readFileSync } from 'node:fs';
const groups = JSON.parse(readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify(checkDirectory({kind:'paperbridge-groups-v1',groups})));
"""
    result = subprocess.run(["node", "--experimental-transform-types", "--input-type=module", "-e", src],
                            input=json.dumps([profile(p) for p in paths]).encode(),
                            capture_output=True, cwd=ROOT, timeout=20)
    if result.returncode or not result.stdout or not result.stdout.isascii() or len(result.stdout) > 16384:
        raise ValueError("Invalid or duplicate group, unexpected private field, or unsupported Node version")
    return result.stdout


def package(data):
    addon = ROOT / "build" / "addon"
    version = json.loads((ROOT / "plugin" / "manifest.json").read_bytes())["version"]
    buffer = io.BytesIO()
    with zipfile.ZipFile(ROOT / "dist" / f"PaperBridge-{version}.xpi") as original:
        if len(original.namelist()) != len(FILES) or set(original.namelist()) != FILES:
            raise ValueError("Expected the public build")
        with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as out:
            for info in original.infolist():
                part = original.read(info)
                if (addon / info.filename).read_bytes() != part:
                    raise ValueError("Public build mismatch")
                out.writestr(info.filename, part)
            out.writestr("group.paperbridge", data)
    return buffer.getvalue()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("settings", type=Path, nargs="+")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    os.umask(0o077)
    try:
        if args.out.suffix not in (".paperbridge", ".xpi") or ROOT in args.out.resolve().parents:
            raise ValueError("Write a private .paperbridge or .xpi outside the repository")
        data = catalog(args.settings)
        if args.out.suffix == ".xpi":
            data = package(data)
        with args.out.open("xb") as stream:
            stream.write(data)
    except (OSError, ValueError, subprocess.SubprocessError, zipfile.BadZipFile):
        parser.error("Check inputs, build, Node version and output location. Choose a new file.")
    print(f"Private group catalog created for {len(args.settings)} group(s). Keep it private.")


if __name__ == "__main__":
    main()
