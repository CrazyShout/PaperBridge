"""Observe persisted download recovery after a native application and service restart."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

from native_smoke import REPO, prepare


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def run(exe, scratch, server_scratch, wsl=False):
    def native(path):
        if wsl:
            return subprocess.check_output(["wslpath", "-w", str(path)], text=True).strip()
        return str(path)

    server_root = Path(tempfile.mkdtemp(prefix="paperbridge-smoke-", dir=server_scratch))
    root = Path(tempfile.mkdtemp(prefix="paperbridge-smoke-", dir=scratch))
    profile = root / "profile"
    print("Native restart test", root.name, server_root.name, flush=True)
    node = ["node", str(REPO / "tests/native-restart.mjs"), str(server_root)]
    subprocess.run(node + ["seed"], check=True, timeout=30)
    session = json.loads((server_root / "restart-session.json").read_bytes())
    prepare(root, session, native(profile), native(root / "data"), native(root), restart=True)
    spec = profile / "native-fixtures.json"
    info = json.loads(spec.read_bytes())
    info["sha256"] = session["fixtureHash"]
    cmd = [str(exe), "-no-remote", "-profile", native(profile)]
    records = []
    server = None
    try:
        with (root / "native.log").open("wb") as log, (server_root / "node.log").open("wb") as node_log:
            for phase in ("offline", "automatic"):
                info["phase"] = phase
                spec.write_text(json.dumps(info))
                proc = subprocess.Popen(cmd, cwd=exe.parent, stdout=log, stderr=subprocess.STDOUT)
                if phase == "automatic":
                    marker = profile / "awaiting-reconnect.json"
                    deadline = time.monotonic() + 60
                    while not marker.exists() and proc.poll() is None and time.monotonic() < deadline:
                        time.sleep(0.2)
                    if marker.exists():
                        require(json.loads(marker.read_bytes())["operationId"] == info["op"], "Wrong operation")
                        server = subprocess.Popen(node + ["resume"], stdout=subprocess.PIPE, stderr=node_log, text=True)
                        require(server.stdout.readline().strip() == "ready", "Service restart failed")
                status = proc.wait(timeout=120)
                require(status == 0, "Desktop did not exit cleanly")
                report = json.loads((profile / ("restart-" + phase + ".json")).read_bytes())
                print(phase, report.get("status"), report.get("state"), report.get("error", ""), flush=True)
                require(report["status"] == "pass" and report["phase"] == phase, "Native test failed")
                task = next(iter(json.loads((root / "data/group-cloud-sync/state.json").read_bytes())["tasks"].values()))
                require(task["state"] == report["state"] and task["operationId"] == report["operationId"],
                        "State after quit does not match the observed task")
                if phase == "offline":
                    info.update(op=task["operationId"], attempts=task["attempts"])
                else:
                    require(task["operationId"] == info["op"] and report["sha256"] == session["fixtureHash"],
                            "Recovery changed the task or file")
                records.append({**report, "process": proc.pid})
    finally:
        if server is not None and server.poll() is None:
            server.terminate()
            server.wait(timeout=15)
    events = [json.loads(line) for line in (server_root / "restart-events.jsonl").read_text().splitlines()]
    require(records[0]["process"] != records[1]["process"], "No cold restart")
    require([(e["kind"], e["phase"]) for e in events] == [
        ("upload", "seed"), ("read", "seed"), ("read", "resume")], "Unexpected provider transfers")
    (server_root / "native-recovery.json").write_text(json.dumps(records, indent=2))
    print("One publication, one verification, one automatic download, original operation retained.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--executable", required=True, type=Path)
    parser.add_argument("--scratch", required=True, type=Path)
    parser.add_argument("--server-scratch", type=Path, help="Use a private Linux directory for WSL")
    parser.add_argument("--wsl", action="store_true")
    args = parser.parse_args()
    if args.wsl and not args.server_scratch:
        parser.error("WSL needs a Linux --server-scratch")
    os.umask(0o077)
    run(args.executable.resolve(strict=True), args.scratch.resolve(strict=True),
        (args.server_scratch or args.scratch).resolve(strict=True), args.wsl)
