"""Check the real OpenList API using a new local driver, never an existing mount."""
import argparse
import http.client
import http.server
import threading
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import time

REPO = Path(__file__).resolve().parents[1]


def api(port, route, body=None, token=None):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=8)
    try:
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = token
        connection.request("GET" if body is None else "POST", "/api/" + route,
                           None if body is None else json.dumps(body), headers)
        response = connection.getresponse()
        result = json.loads(response.read(1048576))
        if response.status != 200 or result.get("code") != 200:
            raise RuntimeError(route.split("?")[0] + " rejected, code " + str(result.get("code")))
        return result.get("data")
    finally:
        connection.close()


def initialize(root, port):
    credentials = {"username": "localfixture", "password": secrets.token_urlsafe(32)}
    api(port, "public/init/setup", credentials)
    jwt = api(port, "auth/login", credentials)["token"]
    token = api(port, "admin/setting/get?key=token", token=jwt)["value"]
    if not token:
        raise RuntimeError("Missing local instance token")
    sign = api(port, "admin/setting/get?key=sign_all", token=token)
    sign["value"] = "true"
    api(port, "admin/setting/save", [sign], token)
    mount = {"driver": "Local", "mount_path": "/paperbridge", "web_proxy": True, "cache_expiration": 0,
             "addition": json.dumps({"root_folder_path": str(root / "objects"), "mkdir_perm": "700",
                                     "thumbnail": False, "pdf_thumbnail": False})}
    api(port, "admin/storage/create", mount, token)
    with (root / "local-service-token").open("x") as file:
        file.write(token)


class UnavailableTool(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(503)
        self.send_header("Connection", "close")
        self.end_headers()

    do_POST = do_GET

    def log_message(self, *args):
        pass


def initialize_offline_fixture(executable, root, data, env, stub_port):
    # Initialize only the newly created test database. OpenList's default
    # offline-downloader probes might otherwise contact unrelated local apps.
    with (root / "init.log").open("wb") as log:
        result = subprocess.run([str(executable), "storage", "list", "--data", str(data)],
                                cwd=root, input=b"q", env=env, stdout=log, stderr=subprocess.STDOUT, timeout=15, start_new_session=True)
    database = data / "data.db"
    # The table UI may have no terminal in CI. Require the actual empty tables.
    if not database.is_file() or database.is_symlink() or result.returncode not in (0, 1):
        raise RuntimeError("Fixture initialization failed")
    db = sqlite3.connect(str(database))
    try:
        if db.execute("SELECT count(*) FROM x_storages").fetchone()[0] != 0:
            raise RuntimeError("New test storage expected")
        with db:
            for name in ("aria2_uri", "transmission_uri", "qbittorrent_url"):
                value = "http://127.0.0.1:" + str(stub_port) + "/"
                if db.execute("UPDATE x_setting_items SET value=? WHERE key=?", (value, name)).rowcount != 1:
                    raise RuntimeError("Unexpected local fixture schema")
    finally:
        db.close()


def run(executable, scratch, pair_root=None):
    root = Path(tempfile.mkdtemp(prefix="paperbridge-openlist-", dir=scratch))
    if pair_root is not None:
        if (not re.fullmatch(r"paperbridge-pair-[a-f0-9]+", pair_root.name) or pair_root.parent != scratch
                or not pair_root.is_dir() or any(pair_root.iterdir()) or pair_root.stat().st_mode & 0o077):
            raise ValueError("Pair root must be an empty private child of scratch")
        (pair_root / "provider.txt").write_text(root.name)
    else:
        print("Isolated OpenList fixture", root.name, flush=True)
    data = root / "data"
    data.mkdir()
    (root / "objects").mkdir()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    config = {"scheme": {"address": "127.0.0.1", "http_port": port, "https_port": -1},
              "tls_insecure_skip_verify": False, "log": {"enable": False},
              "database": {"type": "sqlite3", "db_file": str(data / "data.db")},
              "jwt_secret": secrets.token_hex(32)}
    for service in ("mcp", "s3", "ftp", "sftp"):
        config[service] = {"enable": False}
    (data / "config.json").write_text(json.dumps(config))
    (root / "fixture.json").write_text(json.dumps({"mode": "local-driver", "port": port}))
    # Do not inherit OpenList deployment overrides, credentials or proxy variables.
    env = {"HOME": str(root), "TMPDIR": str(root), "PATH": os.defpath}
    # Give optional offline tools an isolated, immediate negative response.
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), UnavailableTool) as stub:
        initialize_offline_fixture(executable, root, data, env, stub.server_port)
        worker = threading.Thread(target=stub.serve_forever, daemon=True)
        worker.start()
        try:
            exercise(root, data, port, env, executable, pair_root)
        finally:
            stub.shutdown()
            worker.join(3)


def exercise(root, data, port, env, executable, pair_root):
    for phase in ("new", "restart"):
        # Access logs can contain signed URLs. Discard provider logs in the fixture.
        with open(os.devnull, "wb") as log:
            proc = subprocess.Popen([str(executable), "server", "--data", str(data)],
                                    env=env, cwd=root, stdout=log, stderr=subprocess.STDOUT)
            try:
                started = time.monotonic()
                while time.monotonic() - started < 90:
                    if proc.poll() is not None:
                        raise RuntimeError("Isolated OpenList failed to start")
                    try:
                        info = api(port, "public/init_status")
                        break
                    except (OSError, http.client.HTTPException):
                        time.sleep(0.25)
                else:
                    raise RuntimeError("No local OpenList response")
                (root / (phase + "-startup.json")).write_text(json.dumps(
                    {"readyMs": round((time.monotonic() - started)*1000)}))
                if info["initialized"] is not (phase == "restart"):
                    raise RuntimeError("Unexpected initialization state")
                if phase == "new":
                    initialize(root, port)
                if pair_root is not None:
                    subprocess.run([str(Path(shutil.which("node")).resolve()), str(REPO / "tests/native-pair.mjs"),
                                    str(pair_root), str(root)], timeout=260, check=True)
                    return
                subprocess.run(["node", str(REPO / "tests/openlist-roundtrip.mjs"), str(root), phase],
                               timeout=180, check=True)
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    proc.wait(timeout=20)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--executable", required=True, type=Path)
    parser.add_argument("--scratch", required=True, type=Path)
    parser.add_argument("--pair-root", type=Path, help="Optional empty private paperbridge-pair-<hex> directory")
    args = parser.parse_args()
    os.umask(0o077)
    run(args.executable.resolve(strict=True), args.scratch.resolve(strict=True),
        args.pair_root.resolve(strict=True) if args.pair_root else None)
