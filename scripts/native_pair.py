"""Run one signed-out native peer or verify both peer reports and test server events."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from native_smoke import REPO, prepare


def check(condition, message):
    if not condition:
        raise ValueError(message)


def launch(executable, scratch, session, role, port=None, wsl=False):
    """Only disposable fixture sessions from tests/native-pair.mjs are allowed."""
    uid = "900001" if role == "A" else "900002"
    check(session.get("fixture") == "paperbridge-pair" and session.get("userId") == uid
          and session.get("groups") == ["999000001"] and session.get("write") is True,
          "Use the synthetic test session for the selected role")
    session = dict(session, port=port if port is not None else session["port"])
    check(type(session["port"]) is int and 0 < session["port"] <= 65535, "Invalid local port")
    executable = executable.resolve(strict=True)
    if wsl:
        check(executable.name.lower() == "zotero.exe", "Expected native Windows executable")

    def native(path):
        if wsl:
            return subprocess.check_output(["wslpath", "-w", str(path)], text=True).strip()
        return str(path)

    root = Path(tempfile.mkdtemp(prefix="paperbridge-smoke-", dir=scratch.resolve(strict=True)))
    print("Isolated peer", role, root.name, flush=True)
    fixtures = root / "fixtures"
    fixtures.mkdir()
    own, peer = (REPO / "tests/fixtures" / name for name in ("plain.pdf", "different.pdf"))
    if role == "B":
        own, peer = peer, own
    shutil.copyfile(own, fixtures / "outbound.pdf")
    sha = hashlib.sha256(peer.read_bytes()).hexdigest()
    prepare(root, session, native(root / "profile"), native(root / "data"), native(fixtures), role, sha)
    with (root / "native.log").open("wb") as log:
        subprocess.run([str(executable), "-no-remote", "-profile", native(root / "profile")],
                       cwd=executable.parent, stdout=log, stderr=subprocess.STDOUT, timeout=160, check=True)
    report = root / "profile/native-report.json"
    result = json.loads(report.read_bytes())
    check(result.get("status") == "pass" and result.get("role") == role, "Native peer failed")
    print("Passed", result["os"], result["build"], report.name, flush=True)
    return report


def verify(mac, windows, events):
    a, b = (json.loads(p.read_bytes()) for p in (mac, windows))
    audit = [json.loads(line) for line in events.read_text().splitlines() if line.strip()]
    check(len(audit) == 6, "Expected exactly two writes and four reads")
    check(a["os"] == "Darwin" and b["os"] == "WINNT", "Both native platforms required")
    check(a["role"] == "A" and b["role"] == "B", "Wrong roles")
    check(a["sent"]["sha256"] != b["sent"]["sha256"], "The fixtures must differ")
    storage = a.get("storage")
    check(storage in ("OpenList Local","memory") and storage == b.get("storage"), "Inconsistent provider")
    check(all(e.get("provider","memory")==storage for e in audit), "Unexpected storage boundary")
    for source, destination in ((a, b), (b, a)):
        check(source["status"] == "pass" and source["realAccounts"] is False and
              source["officialSync"] is False and source["externalCloud"] is False and source["automaticUpload"] is True, "Wrong test mode")
        send, receive = source["sent"], destination["received"]
        check(send["sha256"] == receive["sha256"] and send["sizeBytes"] == receive["sizeBytes"]
              and send["attachmentKey"] == receive["key"], "Mismatched PDF")
        check(destination["peerInitiallyMissing"] and destination["cachedRead"] and
              destination["readerPages"] == 3 and destination["groupFileSyncDisabled"], "Unverified reader")
        selected = [e for e in audit if e["key"] == receive["key"]]
        check([e["kind"] for e in selected] == ["upload", "read", "read"], "Unexpected transfer count")
        check(all(e["hash"] == receive["sha256"] and e["bytes"] == receive["sizeBytes"]
                  for e in selected), "Wrong provider bytes")
    return {"storage":storage, "automaticUpload":True,"objects": 2, "writes": 2, "verificationReads": 2, "peerReads": 2, "duplicateTransfers": 0}


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="mode", required=True)
    peer = sub.add_parser("peer")
    peer.add_argument("--role", choices=["A", "B"], required=True)
    peer.add_argument("--session", type=Path, required=True)
    peer.add_argument("--port", type=int)
    peer.add_argument("--executable", type=Path, required=True)
    peer.add_argument("--scratch", type=Path, required=True)
    peer.add_argument("--wsl", action="store_true", help="Use WSL to launch native Windows Zotero")
    compare = sub.add_parser("verify")
    for name in ("mac", "windows", "events"):
        compare.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    if args.mode == "peer":
        report = launch(args.executable, args.scratch, json.loads(args.session.read_bytes()),
                        args.role, args.port, args.wsl)
        print(report)
    else:
        print(json.dumps(verify(args.mac, args.windows, args.events)))


if __name__ == "__main__":
    main()
