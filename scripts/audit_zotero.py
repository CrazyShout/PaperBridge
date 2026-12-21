"""Compare adapter-facing Zotero modules from two local vendor distributions."""
import argparse
import configparser
import hashlib
from io import BytesIO
import json
from pathlib import Path
import zipfile

MODULES = (
    "xpcom/attachments.js", "xpcom/file.js", "xpcom/reader.js", "zoteroPane.js",
    "xpcom/data/dataObjects.js", "xpcom/data/library.js",
    "xpcom/data/item.js", "xpcom/data/items.js", "xpcom/annotations.js",
    "xpcom/pdfWorker/manager.js", "xpcom/sync/syncRunner.js", "xpcom/sync/syncLocal.js",
    "xpcom/storage/storageLocal.js", "xpcom/storage/zfs.js", "elements/duplicatesMergePane.js",
    "xpcom/sync/syncAPIClient.js", "xpcom/sync/syncEngine.js", "xpcom/storage/storageUtilities.js",
    "xpcom/data/dataObject.js", "xpcom/plugins.js", "xpcom/users.js", "xpcom/data/groups.js",
    "xpcom/data/group.js", "zoteroPane.xhtml",
)


def read_entry(package, name, limit):
    if package.namelist().count(name) != 1 or package.getinfo(name).file_size > limit:
        raise ValueError("Expected one bounded vendor entry for " + name)
    return package.read(name)


def inspect(source):
    if source.suffix.lower() == ".zip":
        with zipfile.ZipFile(source) as bundle:
            base = "Zotero_win-x64/app/"
            config = read_entry(bundle, base + "application.ini", 65536)
            src = BytesIO(read_entry(bundle, base + "omni.ja", 150 * 1024 * 1024))
    else:
        if source.suffix == ".app":
            source = source / "Contents/Resources/app"
        if source.is_dir():
            source = source / "omni.ja"
        src = source
        config = source.with_name("application.ini").read_bytes()
    ini = configparser.ConfigParser(interpolation=None)
    ini.read_string(config.decode("utf-8-sig"))
    info = dict(version=ini["App"]["Version"], buildID=ini["App"]["BuildID"])
    if ini["App"]["Name"] != "Zotero":
        raise ValueError("Expected Zotero application.ini")
    with zipfile.ZipFile(src) as package:
        hashes = {name: hashlib.sha256(read_entry(package, "chrome/content/zotero/" + name,
                                                   16 * 1024 * 1024)).hexdigest() for name in MODULES}
    return info, hashes


def compare(left, right):
    a, first = inspect(left)
    b, second = inspect(right)
    changed = [name for name in MODULES if first[name] != second[name]]
    return {"left": a, "right": b, "modules": len(MODULES), "identical": len(MODULES) - len(changed),
            "changed": changed, "leftSHA256": first, "rightSHA256": second}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("left", type=Path, help=".app, Windows distribution ZIP or app/omni.ja")
    parser.add_argument("right", type=Path)
    parser.add_argument("--require-identical", action="store_true", help="Fail on any module difference")
    args = parser.parse_args()
    result = compare(args.left, args.right)
    print(json.dumps(result, indent=2))
    if args.require_identical and result["changed"]:
        raise SystemExit(1)
