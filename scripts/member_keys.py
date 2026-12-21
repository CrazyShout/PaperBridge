#!/usr/bin/python3 -I
"""OpenSSH AuthorizedKeysCommand for the dedicated, forwarding-only account."""
import json
from pathlib import Path
import re
import sqlite3
import sys
import time


def authorized(config, username, public):
    if not re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}",username) or username == "root" or not re.fullmatch(r"AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}", public):
        return None
    cfg = json.loads(Path(config).read_text())
    if username != cfg.get("memberUser"):
        return None
    port = cfg.get("port")
    if not cfg.get("memberPort") or type(port) is not int or not 1024 <= port <= 65535:
        return None
    file = Path(cfg["stateDir"]) / "manifest.sqlite"
    db = sqlite3.connect(file.as_uri() + "?mode=ro", uri=True, timeout=2)
    now = int(time.time() * 1000)
    key = "ssh-ed25519 " + public
    try:
        if db.execute("SELECT value FROM meta WHERE name='namespace'").fetchone() != (cfg["storageNamespace"],):
            return None
        ok = db.execute("""SELECT i.group_id,s.groups_json FROM invitations i JOIN sessions s ON s.owner=i.sponsor
             LEFT JOIN sponsor_leases l ON l.owner=s.owner
             WHERE i.revoked=0 AND s.expires>0 AND max(s.expires,coalesce(l.until_ms,0))>? AND (i.canwrite=0 OR s.canwrite=1) AND
             ((i.device IS NULL AND i.deadline>? AND i.bootstrap=?) OR i.device=?)""",
             (now,now,key,key)).fetchall()
        if len(ok)!=1 or ok[0][0] not in cfg["groups"] or ok[0][0] not in json.loads(ok[0][1]):
            return None
        return 'restrict,port-forwarding,permitopen="127.0.0.1:%d",command="/bin/false" %s' % (port,key)
    finally:
        db.close()


if __name__ == "__main__":
    try:
        value = authorized(*sys.argv[1:])
        if value:
            print(value)
    except Exception:
        sys.exit(1)
