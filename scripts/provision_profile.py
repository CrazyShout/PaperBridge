"""Provision a dedicated PaperBridge profile without editing any existing library."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import stat
import time
import urllib.parse
import urllib.request
import uuid
import zipfile

REPO = Path(__file__).resolve().parents[1]
GROUP = re.compile(r"[1-9][0-9]{0,14}")
MAX_INFO = 16384


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def service_info(endpoint, token):
    request = urllib.request.Request(endpoint.rstrip("/") + "/v1/session",
                                     headers={"Authorization": "Bearer " + token})
    # Ignore machine-wide proxy settings for credentials sent to local loopback.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(request, timeout=20) as response:
        raw = response.read(MAX_INFO + 1)
        if response.status != 200 or len(raw) > MAX_INFO:
            raise ValueError("invalid_service_info")
        return json.loads(raw)


def group_list(ids):
    if (not isinstance(ids, list) or not 1 <= len(ids) <= 100 or
            not all(isinstance(i, str) and GROUP.fullmatch(i) for i in ids) or len(set(ids)) != len(ids)):
        raise ValueError("invalid_group")
    return ids


def private_json(filename, value):
    fd = os.open(filename, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as stream:
        json.dump(value, stream, indent=2)


def read_session(filename):
    info = filename.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1
            or info.st_mode & 0o077 or info.st_size > MAX_INFO):
        raise ValueError("unsafe_session_file")
    return json.loads(filename.read_bytes())


def validate_endpoint(endpoint):
    if (not isinstance(endpoint, str) or
            not re.fullmatch(r"http://127\.0\.0\.1(?::[1-9][0-9]{0,4})?/?", endpoint)):
        raise ValueError("local_endpoint_required")
    try:
        urllib.parse.urlsplit(endpoint).port
    except ValueError as err:
        raise ValueError("local_endpoint_required") from err


def member_port(session, override=None):
    if not isinstance(session, dict):
        raise ValueError("invalid_service_session")
    hint = session.get("localPort", 28475)
    for value in [hint] + ([] if override is None else [override]):
        if type(value) is not int or not 1 <= value <= 65535:
            raise ValueError("local_endpoint_required")
    if "storageNamespace" in session and (
        not isinstance(session["storageNamespace"], str) or
        not re.fullmatch(r"[a-zA-Z0-9_-]{8,64}", session["storageNamespace"])
    ):
        raise ValueError("invalid_service_session")
    return hint if override is None else override


def discover(endpoint, session, fetch=None):
    validate_endpoint(endpoint)
    token = session.get("token") if isinstance(session, dict) else None
    if not isinstance(token, str) or not re.fullmatch(r"[a-f0-9]{64}", token):
        raise ValueError("invalid_service_session")
    member_port(session)
    info = service_info(endpoint, token) if fetch is None else fetch()
    if (not isinstance(info, dict) or type(info.get("schemaVersion")) is not int or info["schemaVersion"] != 1
            or not isinstance(info.get("storageNamespace"), str)
            or not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", info["storageNamespace"])):
        raise ValueError("invalid_service_info")
    if (not isinstance(info.get("userId"), str) or info["userId"] != str(session.get("userId"))
            or not GROUP.fullmatch(info["userId"])):
        raise ValueError("account_mismatch")
    if "storageNamespace" in session and session["storageNamespace"] != info["storageNamespace"]:
        raise ValueError("deployment_mismatch")
    grants = info.get("groups")
    if (not isinstance(grants, list) or
            any(not isinstance(g, dict) or type(g.get("write")) is not bool for g in grants)):
        raise ValueError("invalid_service_info")
    available = group_list([g.get("groupId") for g in grants])
    maximum = info.get("maxBytes", 67108864)
    if type(maximum) is not int or not 8 <= maximum <= 512 * 1024 * 1024:
        raise ValueError("invalid_service_info")
    if "expiresAt" in info:
        if type(info["expiresAt"]) is not int:
            raise ValueError("invalid_service_info")
        if info["expiresAt"] <= time.time() * 1000:
            raise ValueError("expired")
    return info, available, maximum


def provision(root, endpoint, session, group_ids, xpi, fetch=None, *, manual_upload=False):
    root = Path(root)
    validate_endpoint(endpoint)
    if root.is_symlink() or not root.is_absolute():
        raise ValueError("absolute_private_root_required")
    root = root.resolve()
    if root.exists() and (not root.is_dir() or any(root.iterdir())):
        raise ValueError("root_must_be_empty")
    if root.exists() and root.stat().st_uid != os.getuid():
        raise ValueError("absolute_private_root_required")
    if not xpi.is_file() or xpi.is_symlink():
        raise ValueError("build_xpi_first")
    with zipfile.ZipFile(xpi) as package:
        manifest = json.loads(package.read("manifest.json"))
    if (manifest.get("name") != "PaperBridge" or
            manifest.get("applications", {}).get("zotero", {}).get("id") != "paperbridge@local.research"):
        raise ValueError("wrong_addon")
    if group_ids is not None:
        group_list(group_ids)
    info, available, maximum = discover(endpoint, session, fetch)
    token, grants = session["token"], info["groups"]
    if group_ids is None and len(available) != 1:
        raise ValueError("choose_groups_explicitly")
    groups = group_ids or available
    if not set(groups).issubset(available):
        raise ValueError("group_not_authorized")
    auto_upload = not manual_upload and any(g["write"] and g["groupId"] in groups for g in grants)
    return create_profile(root, xpi, {
        "storageNamespace": info["storageNamespace"], "groupIds": groups,
        "endpoint": endpoint, "sessionToken": token, "expectedUserId": info["userId"],
        "autoUpload": auto_upload, "maxBytes": maximum, "standardHashes": {},
    })


def create_profile(root, xpi, fields):
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    if any(root.iterdir()) or root.is_symlink():
        raise ValueError("root_must_be_empty")
    root.chmod(0o700)
    profile, data = root / "profile", root / "data"
    for directory in (profile, data, profile / "extensions"):
        directory.mkdir(mode=0o700)
    ident = str(uuid.uuid4())
    private_json(data / ".zgcs-isolated.json", {"profileId": ident, "profileDir": str(profile)})
    private_json(profile / "group-cloud-sync.json", {
        **fields, "schemaVersion": 1, "profileId": ident, "dataDir": str(data),
    })
    prefs = {
        "extensions.zotero.useDataDir": True, "extensions.zotero.dataDir": str(data),
        "extensions.zotero.sync.storage.groups.enabled": False,
        "extensions.zotero.sync.autoSync": True,
        "extensions.autoDisableScopes": 0, "extensions.startupScanScopes": 1,
    }
    (profile / "user.js").write_text("// Dedicated PaperBridge profile\n" + "".join(
        "user_pref(" + json.dumps(k) + ", " + json.dumps(v) + ");\n" for k, v in prefs.items()))
    (profile / "user.js").chmod(0o600)
    shutil.copyfile(xpi, profile / "extensions/paperbridge@local.research.xpi")
    return profile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--endpoint")
    parser.add_argument("--session-file", type=Path, required=True)
    parser.add_argument("--group", action="append", help="Repeat for each authorized private group")
    parser.add_argument("--manual-upload", action="store_true", help="Only publish PDFs on explicit request")
    version = json.loads((REPO / "plugin/manifest.json").read_text())["version"]
    parser.add_argument("--xpi", type=Path, default=REPO / "dist" / ("PaperBridge-" + version + ".xpi"))
    args = parser.parse_args()
    try:
        os.umask(0o077)
        session = read_session(args.session_file)
        endpoint = args.endpoint or f"http://127.0.0.1:{member_port(session)}/"
        profile = provision(args.root, endpoint, session, args.group,
                            args.xpi, manual_upload=args.manual_upload)
    except Exception as err:
        code = str(err) if type(err) is ValueError and re.fullmatch(r"[a-z_]+", str(err)) else type(err).__name__
        raise SystemExit("Provisioning failed: " + code) from None
    print("Dedicated profile created:", profile)
    print("Log in to the matching Zotero account and restart this profile. Keep group file sync disabled.")


if __name__ == "__main__":
    main()
