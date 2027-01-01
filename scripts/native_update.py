"""Exercise Zotero's real update manager. Supply a trusted previous XPI and executable."""
import argparse
import base64
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import ssl
import subprocess
import tempfile
import threading
import zipfile

REPO = Path(__file__).resolve().parents[1]
ID = "paperbridge@local.research"
FEED = "https://github.com/CrazyShout/PaperBridge/releases/latest/download/updates.json"


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def setup_server(root, feed, xpi, mode, hits):
    # An ephemeral CA scoped to this disposable Zotero profile only. No system trust changes.
    def openssl(*args):
        subprocess.run(["openssl", *args], cwd=root, check=True, capture_output=True)
    openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=PB Test Only",
            "-addext", "basicConstraints=critical,CA:TRUE", "-keyout", "ca.key", "-out", "ca.crt")
    openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=127.0.0.1",
            "-keyout", "localhost.key", "-out", "localhost.csr")
    (root / "tls.cnf").write_text("subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n")
    openssl("x509", "-req", "-days", "1", "-in", "localhost.csr", "-CA", "ca.crt", "-CAkey", "ca.key",
            "-CAcreateserial", "-extfile", "tls.cnf", "-out", "localhost.crt")
    ca = ssl.PEM_cert_to_DER_cert((root / "ca.crt").read_text())
    (root / "ca.key").unlink()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.path == "/updates.json":
                body, mime = json.dumps(feed).encode(), "application/json"
            elif self.path == "/" + xpi.name:
                body, mime = xpi.read_bytes(), "application/x-xpinstall"
            else:
                self.send_error(404)
                return
            hits.append(self.path)
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(root / "localhost.crt", root / "localhost.key")
    server.socket = context.wrap_socket(server.socket, server_side=True)
    origin = "https://127.0.0.1:" + str(server.server_port)
    update, = feed["addons"][ID]["updates"]
    update["update_link"] = origin + "/" + xpi.name
    if mode == "hash":
        update["update_hash"] = "sha256:" + "0" * 64
    if mode == "incompatible":
        update["applications"]["zotero"] = {"strict_min_version": "99.0.0", "strict_max_version": "99.0.0"}
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, origin + "/updates.json", base64.b64encode(ca).decode("ascii")


def run(root, exe, previous, mode):
    profile = root / "profile"
    extensions = profile / "extensions"
    extensions.mkdir(parents=True)
    (root / "data").mkdir()
    (root / "fixture-only").touch()
    shutil.copyfile(REPO / "tests/fixtures/plain.pdf", root / "plain.pdf")
    version = json.loads((REPO / "plugin/manifest.json").read_bytes())["version"]
    xpi = REPO / "dist" / ("PaperBridge-" + version + ".xpi")
    feed = json.loads((REPO / "dist/updates.json").read_bytes())
    assert feed["addons"][ID]["updates"][0]["update_hash"] == "sha256:" + digest(xpi)
    test_xpi = extensions / (ID + ".xpi")
    server, url, ca = None, FEED, None
    hits = []
    if mode not in ("github", "current"):
        server, url, ca = setup_server(root, feed, xpi, mode, hits)
    try:
        # Only redirect the previous package for local HTTPS tests. For a live
        # feed check both the installed and replacement archives stay identical.
        original = xpi if mode == "current" else previous
        with zipfile.ZipFile(original) as src:
            metadata = json.loads(src.read("manifest.json"))
            app = metadata["applications"]["zotero"]
            assert app["id"] == ID
            start = metadata["version"]
            if server:
                app["update_url"] = url
                with zipfile.ZipFile(test_xpi, "w", zipfile.ZIP_DEFLATED) as dst:
                    for name in src.namelist():
                        dst.writestr(name, json.dumps(metadata).encode() if name == "manifest.json" else src.read(name))
            else:
                assert app["update_url"] == FEED
                shutil.copyfile(original, test_xpi)
                assert digest(original) == digest(test_xpi)
        ini = exe.parent / "app/application.ini"
        if not ini.is_file():
            ini = exe.parent.parent / "Resources/app/application.ini"
        host = next(line.split("=", 1)[1] for line in ini.read_text().splitlines() if line.startswith("Version="))
        blocked = app["strict_max_version"] == "10.0.11" and host.startswith("11.")
        observer = "pb-update-test@local.research"
        observer_manifest = json.loads((REPO / "plugin/manifest.json").read_bytes())
        observer_manifest["name"] = "PaperBridge fixture observer"
        observer_manifest["applications"]["zotero"]["id"] = observer
        observer_manifest["applications"]["zotero"]["update_url"] = "https://observer.invalid/updates.json"
        observer_manifest.pop("icons", None)
        with zipfile.ZipFile(extensions / (observer + ".xpi"), "w") as dst:
            dst.writestr("manifest.json", json.dumps(observer_manifest))
            dst.writestr("bootstrap.js", (REPO / "tests/native-update.js").read_bytes())
        expect_new = mode in ("upgrade", "github", "current")
        spec = dict(mode=mode, profile=str(profile), url=url, ca=ca, start=start, incompatibleStart=blocked,
                    expected=version if expect_new else start, digest=digest(xpi if expect_new else test_xpi),
                    paper=digest(root / "plain.pdf"))
        (root / "case.json").write_text(json.dumps(spec))
        prefs = {
            "extensions.zotero.useDataDir": True, "extensions.zotero.dataDir": str(root / "data"),
            "extensions.zotero.httpServer.enabled": False, "extensions.zotero.sync.autoSync": False,
            "extensions.zotero.sync.storage.groups.enabled": True, "extensions.zotero.firstRun2": False,
            "extensions.zotero.sync.reminder.setUp.enabled": False, "extensions.zotero.automaticScraperUpdates": False,
            "extensions.zoteroMacWordIntegration.skipInstallation": True, "extensions.zoteroWinWordIntegration.skipInstallation": True,
            "extensions.zoteroOpenOfficeIntegration.skipInstallation": True, "extensions.autoDisableScopes": 0,
            "extensions.startupScanScopes": 1, "extensions.update.background.url": "",
        }
        (profile / "user.js").write_text("".join(
            "user_pref(" + json.dumps(k) + ", " + json.dumps(v) + ");\n" for k, v in prefs.items()))
        try:
            subprocess.run([str(exe), "-headless", "-no-remote", "-profile", str(profile)], cwd=exe.parent,
                           capture_output=True, check=True, timeout=150)
        finally:
            report = root / "report.json"
            result = json.loads(report.read_bytes()) if report.exists() else {}
            print(json.dumps(dict(result, requests=hits)), flush=True)
        assert result.get("success") and digest(test_xpi) == spec["digest"]
        if server:
            assert "/updates.json" in hits and (("/" + xpi.name in hits) == (mode != "incompatible"))
    finally:
        if server:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--executable", type=Path, required=True)
    parser.add_argument("--previous", type=Path, required=True)
    parser.add_argument("--published", action="store_true", help="Test the public feed after publication")
    args = parser.parse_args()
    os.umask(0o077)
    for case in (["github", "current"] if args.published else ["incompatible", "hash", "upgrade"]):
        with tempfile.TemporaryDirectory(prefix="paperbridge-update-") as scratch:
            run(Path(scratch).resolve(), args.executable.resolve(strict=True), args.previous.resolve(strict=True), case)
