"""Exercise the compiled plugin in a new signed-out Zotero profile with local fixtures."""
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

REPO = Path(__file__).resolve().parent.parent


def prepare(root, session, profile_path, data_path, fixture_path, role=None, peer_hash=None, *, lifecycle=False, restart=False):
    profile = root / "profile"
    data = root / "data"
    profile.mkdir()
    data.mkdir()
    (profile / "extensions").mkdir()
    ident = str(uuid.uuid4())
    config = {
        "schemaVersion": 1, "profileId": ident, "dataDir": data_path,
        "storageNamespace": "synthetic-pair" if role else "synthetic-smoke", "groupIds": ["999000001"],
        "endpoint": "http://127.0.0.1:" + str(session["port"]) + "/",
        "sessionToken": session.get("previousToken", session["token"]), "maxBytes": 67108864,
        "standardHashes": {}, "expectedUserId": "900002" if role=="B" else "900001", "autoUpload": role is not None,
    }
    if not lifecycle:
        (data / ".zgcs-isolated.json").write_text(json.dumps({"profileId": ident, "profileDir": profile_path}))
        (profile / "group-cloud-sync.json").write_text(json.dumps(config))
    (profile / "native-fixtures.json").write_text(json.dumps({
        "renewal": session["token"] if "previousToken" in session else None,
        "storage": session.get("storage"), "root": fixture_path, "profile": profile_path, "data": data_path,"role":role,"peerSHA256":peer_hash,
    }))
    prefs = {
        "extensions.zotero.useDataDir": True, "extensions.zotero.dataDir": data_path,
        "extensions.zotero.sync.storage.groups.enabled": lifecycle,
        "extensions.zotero.sync.autoSync": False, "extensions.zotero.sync.storage.enabled": False,
        "extensions.zotero.httpServer.enabled": False, "extensions.zotero.firstRun2": False,
        "extensions.zotero.automaticScraperUpdates": False, "extensions.zotero.sync.reminder.setUp.enabled": False,
        "extensions.zoteroMacWordIntegration.skipInstallation": True,
        "extensions.zoteroWinWordIntegration.skipInstallation": True,
        "extensions.zoteroOpenOfficeIntegration.skipInstallation": True,
        "extensions.autoDisableScopes": 0, "extensions.startupScanScopes": 1,
    }
    (profile / "user.js").write_text("".join(
        "user_pref(" + json.dumps(k) + ", " + json.dumps(v) + ");\n" for k, v in prefs.items()))
    version = json.loads((REPO / "plugin/manifest.json").read_text())["version"]
    production = REPO / "dist" / ("PaperBridge-" + version + ".xpi")
    target = profile / "extensions" / "paperbridge@local.research.xpi"
    if lifecycle:
        shutil.copyfile(production, target)
        if production.read_bytes() != target.read_bytes():
            raise ValueError("Release XPI changed")
        (root / "xpi.sha256").write_text(hashlib.sha256(target.read_bytes()).hexdigest() + "\n")
        observer = "pb-distribution-test@local.research"
        with zipfile.ZipFile(production) as src:
            manifest = json.loads(src.read("manifest.json"))
        manifest["name"] = "PaperBridge distribution observer (test only)"
        manifest["applications"]["zotero"]["id"] = observer
        manifest.pop("icons", None)
        with zipfile.ZipFile(profile / "extensions" / (observer + ".xpi"), "w") as dst:
            dst.writestr("manifest.json", json.dumps(manifest))
            dst.writestr("bootstrap.js", (REPO / "tests/native-distribution.js").read_bytes())
        return
    with zipfile.ZipFile(production) as src, zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as dst:
        for name in src.namelist():
            dst.writestr(name, (REPO / "tests/native-host.js").read_bytes() if name == "bootstrap.js" else src.read(name))
        driver="native-pair.js" if role else "native-restart.js" if restart else "native-smoke.js"
        dst.writestr("native-smoke.js", (REPO / "tests" / driver).read_bytes())
    with zipfile.ZipFile(production) as src, zipfile.ZipFile(target) as dst:
        for name in ("manifest.json", "plugin.js", "icon.png"):
            if src.read(name) != dst.read(name):
                raise ValueError("Test code differs from distribution")
        (root / "plugin.sha256").write_text(hashlib.sha256(src.read("plugin.js")).hexdigest() + "\n")


def lifecycle_test(root, exe, profile_path, data_path, fixture_path, fixtures):
    # Use a separate observer XPI. No API account and no manifest service.
    prepare(root, {"port": 1, "token": "0"*64}, profile_path, data_path, fixture_path, lifecycle=True)
    spec = root / "profile/native-fixtures.json"
    info = json.loads(spec.read_text())
    info["originalSHA256"] = hashlib.sha256((fixtures / "plain.pdf").read_bytes()).hexdigest()
    info["version"] = json.loads((REPO / "plugin/manifest.json").read_text())["version"]
    for phase in ("installed", "disabled", "uninstalled"):
        info["phase"] = phase
        spec.write_text(json.dumps(info))
        with (root / ("distribution-" + phase + ".log")).open("wb") as log:
            subprocess.run([str(exe), "-no-remote", "-profile", profile_path], cwd=exe.parent,
                           stdout=log, stderr=subprocess.STDOUT, check=True, timeout=100)
        report = json.loads((root / "profile" / ("distribution-" + phase + ".json")).read_text())
        print(phase, report.get("status"), report.get("error", ""), flush=True)
        if (report.get("status") != "pass" or report.get("phase") != phase or
                report.get("sha256") != info["originalSHA256"] or
                (phase != "installed" and info["savedKey"] != report.get("attachmentKey"))):
            raise RuntimeError("Invalid lifecycle result")
        info["savedKey"] = report["attachmentKey"]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--executable", required=True, type=Path)
    parser.add_argument("--scratch", required=True, type=Path)
    parser.add_argument("--lifecycle", action="store_true", help="Exercise unchanged XPI across three cold starts")
    args = parser.parse_args()
    os.umask(0o077)
    exe = args.executable.resolve(strict=True)
    root = Path(tempfile.mkdtemp(prefix="paperbridge-smoke-", dir=args.scratch.resolve(strict=True)))
    print("Isolated run", root, flush=True)
    if args.lifecycle:
        fixtures = REPO / "tests/fixtures"
        lifecycle_test(root, exe, str(root / "profile"), str(root / "data"), str(fixtures), fixtures)
        return
    with (root / "server.log").open("w") as log:
        server = subprocess.Popen(["node", str(REPO / "tests/native-loopback.mjs"), str(root)],
                                  stdout=subprocess.PIPE, stderr=log, text=True)
        try:
            if server.stdout.readline().strip() != "ready":
                raise RuntimeError("Fixture service failed")
            session = json.loads((root / "session.json").read_text())
            profile = root / "profile"
            prepare(root, session, str(profile), str(root / "data"), str(REPO / "tests/fixtures"))
            with (root / "native.log").open("w") as native_log:
                proc = subprocess.Popen([str(exe), "-no-remote", "-profile", str(profile)],
                                        stdout=native_log, stderr=subprocess.STDOUT)
                try:
                    status=proc.wait(timeout=130)
                except subprocess.TimeoutExpired:
                    proc.terminate()
                    proc.wait(timeout=20)
                    raise
            report=json.loads((profile / "native-report.json").read_text())
            failures=[case["name"] for case in report.get("results",[]) if case["status"]!="pass"]
            print(json.dumps({"version": report.get("zoteroVersion"), "build":report.get("buildID"),
                              "checks":len(report.get("results",[])), "failed":failures,
                              "setupError":bool(report.get("setupError")), "exit":status}))
            if status or failures or report.get("setupError") or not report.get("finishedAt") or not report.get("results"):
                raise SystemExit(1)
        finally:
            server.terminate()
            server.wait(timeout=15)


if __name__ == "__main__":
    main()
