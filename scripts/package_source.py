"""Create a deterministic source ZIP from one clean, committed PaperBridge tree."""
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import zipfile

REPO = Path(__file__).resolve().parents[1]
ROOT_FILES = {
    ".gitattributes", ".gitignore", ".node-version", "README.md", "LICENSE", "SECURITY.md",
    "CONTRIBUTING.md", "CHANGELOG.md", "package.json", "package-lock.json", "tsconfig.json",
}
SPECIAL = {
    "examples/profile.config.json", "service/config.example.json", "service/request.example.json", "plugin/manifest.json",
    "plugin/icon.png", "tests/fixtures/manifest.json", "tests/fixtures/plain.pdf",
    "tests/fixtures/different.pdf", "tests/fixtures/embedded.pdf",
    "deploy/macos/org.paperbridge.manifest.plist.example", ".github/workflows/check.yml",
}
SOURCE = re.compile(
    r"(?:brand/README\.md|docs/[A-Za-z0-9_.-]+\.md|deploy/(?:windows|macos)/[A-Za-z0-9_-]+\.(?:ps1|cmd|command|md)"
    r"|deploy/openlist/(?:LICENSE|README\.md|install\.py|(?:driver|transport)(?:_test)?\.go|(?:flush|promotion)_test\.go)"
    r"|plugin/bootstrap\.js|(?:plugin/src|shared)/[\w.-]+\.ts|scripts/[\w.-]+\.(?:mjs|py)"
    r"|service/(?:README\.md|[\w.-]+\.mjs|test/[\w.-]+\.test\.mjs)"
    r"|tests/(?:README\.md|[\w.-]+\.(?:test\.(?:ts|mjs)|py)|native-(?:update|daily|distribution|host|loopback|onedrive|pair|restart|smoke)\.m?js|openlist-roundtrip\.mjs))",
    re.ASCII,
)
PRIVATE = re.compile(
    rb'-----BEGIN (?:OPENSSH |RSA |EC )?PRIVATE KEY-----'
    rb'|(?:gh[pousr]_|github_pat_)[0-9A-Za-z_]{30,}'
    rb'|(?:clientSecret|oauth_token_secret|oauth_verifier|oauth_token|oauth_consumer_secret)["\x27]?'
    rb'(?:\s*:\s*["\x27]|\s*=\s*["\x27]?)[A-Za-z0-9._~%-]{12,}'
    rb'|["\x27]?(?:sessionToken|access_token|refresh_token|openlistToken|apiKey|Zotero-API-Key|token)["\x27]?'
    rb'\s*[:=]\s*["\x27][a-zA-Z0-9_/-]{24,}["\x27]'
    rb'|(?:/Users/|/home/)[a-zA-Z0-9._-]+/(?:work|Documents|Library|\.local)/'
    rb'|[A-Za-z]:\\Users\\[a-zA-Z0-9._-]+\\AppData\\Local\\'
    rb'|zotero\.org/groups/[0-9]{6,}(?:[^\d]|$)'
    rb'|(?:\?|&)sign=[a-zA-Z0-9_%+-]{16,}', re.IGNORECASE,
)


def git(*args, repo=REPO):
    return subprocess.check_output(["git", *args], cwd=repo)


def check_path(name):
    path = PurePosixPath(name)
    if (name.endswith(".paperbridge") or not name or name != path.as_posix() or path.is_absolute() or ".." in path.parts
            or "\\" in name or name.endswith("REPORT.md")
            or (name not in ROOT_FILES | SPECIAL and not SOURCE.fullmatch(name))):
        raise ValueError("Unreviewed source path: " + name)


def check_content(name, data):
    if name == "service/request.example.json":
        if json.loads(data) != {"issuer": "ADMIN_USER_ID", "recipient": "MEMBER_USER_ID",
                "groupId": "PRIVATE_GROUP_ID", "write": False, "host": "PUBLIC_IPV4",
                "sshPort": 22, "hostKey": "ssh-ed25519 SERVER_PUBLIC_KEY"}:
            raise ValueError("Use placeholders in the public invitation request")
    if name == "service/config.example.json":
        sample = json.loads(data)
        if (sample.get("groups") != ["REPLACE_PRIVATE_GROUP_ID"] or
                sample.get("storageNamespace") != "REPLACE_WITH_UNIQUE_NAMESPACE" or
                sample.get("memberUser") != "paperbridge_reader" or
                sample.get("openlistMount") != "paperbridge" or
                sample.get("port") != 28475 or sample.get("memberPort") != 28476 or
                sample.get("openlistOrigin") != "http://127.0.0.1:5244" or
                any(k in sample for k in ("autoRenewSponsor","host","sshPort","hostKey","sessionToken"))):
            raise ValueError("Use placeholders in the public service example")
    if name.endswith((".png", ".pdf")):
        return
    data.decode("utf-8")
    if PRIVATE.search(data) or re.search(rb'["\x27]joinKey["\x27]\s*:\s*["\x27][A-Za-z0-9+/]{100,}',data):
        raise ValueError("Review potentially sensitive content in " + name)


def read_tree(repo=REPO):
    rev = git("rev-parse", "--verify", "HEAD", repo=repo).decode().strip()
    if git("status", "--porcelain", "--untracked-files=all", repo=repo):
        raise ValueError("Commit reviewed changes and resolve untracked files before packaging")
    tree = {}
    names = set()
    for entry in git("ls-tree", "-r", "-z", rev, repo=repo).split(b"\0"):
        if not entry:
            continue
        info, raw = entry.split(b"\t", 1)
        mode, kind, blob = info.decode().split()
        name = raw.decode("utf-8")
        check_path(name)
        if (mode not in ("100644", "100755") or kind != "blob" or name.casefold() in names
                or (repo / name).is_symlink()):
            raise ValueError("Unexpected Git entry: " + name)
        names.add(name.casefold())
        data = git("cat-file", "blob", blob, repo=repo)
        check_content(name, data)
        tree[name] = (int(mode, 8), data)
    if not {"LICENSE", "plugin/manifest.json", "package.json", "scripts/build.mjs"}.issubset(tree):
        raise ValueError("Incomplete source tree")
    return rev, tree


def make_archive(repo=REPO):
    rev, tree = read_tree(repo)
    version = json.loads(tree["package.json"][1])["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version) or json.loads(tree["plugin/manifest.json"][1])["version"] != version:
        raise ValueError("Invalid package version")
    target = repo / "dist" / ("PaperBridge-source-" + version + ".zip")
    target.parent.mkdir(exist_ok=True)
    tmp = target.with_suffix(".zip.tmp")
    with zipfile.ZipFile(tmp, "w") as archive:
        archive.comment = ("PaperBridge source " + rev).encode()
        for name, (mode, data) in sorted(tree.items()):
            info = zipfile.ZipInfo("PaperBridge/" + name, (2026, 11, 3, 0, 0, 0))
            info.create_system = 3
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = mode << 16
            archive.writestr(info, data)
    tmp.replace(target)
    digest = hashlib.sha256(target.read_bytes()).hexdigest()
    Path(str(target) + ".sha256").write_text(digest + "  " + target.name + "\n")
    return target


if __name__ == "__main__":
    print(make_archive())
