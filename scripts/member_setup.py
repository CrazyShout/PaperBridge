"""One-use member setup. Private device keys are generated on this computer."""
import base64
import hashlib
import http.client
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import tempfile
import time

from provision_profile import private_json, discover

PUBLIC = r"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}"


def checked_user(data):
    user = data.get("sshUser")
    if not isinstance(user, str) or not re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", user) or user == "root":
        raise ValueError("bad_invitation")
    return user


def validate(data):
    required = {"kind","inviteId","host","hostKey","sshUser","sshPort","remotePort","localPort",
                "storageNamespace","userId","groupId","write","deadline","code","joinKey"}
    if not isinstance(data,dict) or set(data) != required or data.get("kind") != "paperbridge-invite-v1":
        raise ValueError("bad_invitation")
    checked_user(data)
    for key in ("sshPort","remotePort","localPort"):
        if type(data[key]) is not int or not (1 if key=="sshPort" else 1024) <= data[key] <= 65535:
            raise ValueError("bad_invitation")
    if type(data["write"]) is not bool or type(data["deadline"]) is not int:
        raise ValueError("bad_invitation")
    if data["deadline"] <= time.time()*1000:
        raise ValueError("invite_expired")
    for key,pattern in [("userId",r"[1-9][0-9]{0,14}"),("groupId",r"[1-9][0-9]{0,14}"),
                        ("code",r"[0-9a-f]{64}"),("hostKey",PUBLIC),("inviteId",r"[a-f0-9-]{36}"),
                        ("storageNamespace",r"[a-zA-Z0-9_-]{8,64}"),("joinKey",r"[A-Za-z0-9+/=]{300,1600}")]:
        if not isinstance(data[key],str) or not re.fullmatch(pattern,data[key]):
            raise ValueError("bad_invitation")
    try:
        ip = ipaddress.IPv4Address(data["host"])
        if str(ip)!=data["host"] or not ip.is_global or ip.is_multicast:
            raise ValueError()
        key = base64.b64decode(data["joinKey"],validate=True)
        if not key.startswith(b"-----BEGIN OPENSSH "+b"PRIVATE KEY-----\n"):
            raise ValueError()
    except Exception:
        raise ValueError("bad_invitation") from None
    return key


def arguments(data, identity):
    return ["/usr/bin/ssh","-F","none","-NT","-o","BatchMode=yes","-o","IdentitiesOnly=yes",
        "-o","IdentityAgent=none","-o","ForwardAgent=no","-o","GlobalKnownHostsFile=none",
        "-o","UserKnownHostsFile=known_hosts","-o","HostKeyAlias=paperbridge-member",
        "-o","StrictHostKeyChecking=yes","-o","HostKeyAlgorithms=ssh-ed25519","-o","UpdateHostKeys=no",
        "-o","ConnectTimeout=12","-o","ExitOnForwardFailure=yes","-o","ServerAliveInterval=15",
        "-o","ServerAliveCountMax=3","-i",identity,"-p",str(data["sshPort"]),
        "-L",f'127.0.0.1:{data["localPort"]}:127.0.0.1:{data["remotePort"]}',checked_user(data)+"@"+data["host"]]


def private_bytes(p, content):
    with os.fdopen(os.open(p,os.O_CREAT|os.O_WRONLY|os.O_EXCL,0o600),"wb") as file:
        file.write(content)


def open_forward(d, data, key):
    with socket.socket() as sock:
        try:
            sock.bind(("127.0.0.1",data["localPort"]))
        except OSError:
            raise ValueError("member_port_busy") from None
    proc=subprocess.Popen(arguments(data,key), cwd=d,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL,start_new_session=True)
    try:
        for _ in range(85):
            if proc.poll() is not None:
                break
            conn=http.client.HTTPConnection("127.0.0.1",data["localPort"],timeout=2)
            try:
                conn.request("GET","/v1/session")
                r=conn.getresponse()
                if r.status==401 and proc.poll() is None:
                    return proc
            except (OSError,http.client.HTTPException):
                pass
            finally:
                conn.close()
            time.sleep(.2)
        raise ValueError("member_connection")
    except BaseException:
        stop(proc)
        raise


def stop(proc):
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=4)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


def activate(d, data):
    bootstrap=validate(data)
    private_bytes(d/"known_hosts",("paperbridge-member "+data["hostKey"]+"\n").encode("ascii"))
    private_bytes(d/"join",bootstrap)
    subprocess.run(["/usr/bin/ssh-keygen","-q","-t","ed25519","-N","","-C","PaperBridge","-f","device"],
                   cwd=d,stdin=subprocess.DEVNULL,capture_output=True,check=True,timeout=20)
    public=" ".join((d/"device.pub").read_text().split()[:2])
    if not re.fullmatch(PUBLIC,public):
        raise ValueError("member_connection")
    session={k:data[k] for k in ["userId","storageNamespace","localPort"]}
    session["token"]=secrets.token_hex(32)
    payload={k:data[k] for k in ["code","userId","groupId","storageNamespace"]}
    payload.update(device=public,bearerHash=hashlib.sha256(session["token"].encode("ascii")).hexdigest())
    proc=open_forward(d,data,"join")
    try:
        conn=http.client.HTTPConnection("127.0.0.1",data["localPort"],timeout=45)
        try:
            conn.request("POST","/v1/activate",json.dumps(payload),{"Content-Type":"application/json"})
            r=conn.getresponse()
            if r.status!=200:
                raise ValueError("invite_rejected")
            info=json.loads(r.read(16385))
        finally:
            conn.close()
    finally:
        stop(proc)
        (d/"join").unlink(missing_ok=True)
    endpoint=f'http://127.0.0.1:{data["localPort"]}/'
    _,groups,_=discover(endpoint,session,lambda:info)
    if groups!=[data["groupId"]] or info["groups"][0]["write"]!=data["write"]:
        raise ValueError("invite_rejected")
    proc=open_forward(d,data,"device")
    try:
        live,groups,limit=discover(endpoint,session)
        if groups!=[data["groupId"]] or live["groups"][0]["write"]!=data["write"]:
            raise ValueError("invite_rejected")
    finally:
        stop(proc)
    return session,live,limit


def install_invitation(data,root,app,xpi,package,ask,check,finish):
    validate(data)
    if check:
        print("[checked] 已核对邀请格式和有效期。尚未联网激活，邀请仍可使用。")
        return
    print("2/3  仅导入管理员私下签发给本人的邀请。请核对账号和群组。")
    print("邀请领取截止时间（本地）", time.strftime("%Y-%m-%d %H:%M",time.localtime(data["deadline"]/1000)))
    print("Zotero 账号 ID",data["userId"],"· 群组",data["groupId"],
          "·", "可发布" if data["write"] else "只读")
    auto=data["write"] and ask("回车使用手动发布，输入 AUTO 自动发布本群组已有及新增的本地 PDF > ").strip()=="AUTO"
    if ask("独立实例会关闭所有群组的官方附件同步。输入 Y 导入并激活本设备 > ").strip().lower()!="y":
        raise ValueError("cancelled")
    with tempfile.TemporaryDirectory(prefix="paperbridge-member-") as tmp:
        d=Path(tmp)
        session,info,limit=activate(d,data)
        from provision_profile import provision
        profile=provision(root,f'http://127.0.0.1:{data["localPort"]}/',session,[data["groupId"]],xpi,
                          manual_upload=not auto,fetch=lambda:info)
        target=profile/"member-private"
        target.mkdir(mode=0o700)
        for f in ("known_hosts","device"):
            private_bytes(target/f,(d/f).read_bytes())
        config=profile/"group-cloud-sync.json"
        settings=json.loads(config.read_text())
        settings["relay"]={k:data[k] for k in ("host","sshUser","sshPort","remotePort","localPort","hostKey")}
        private_json(profile/".member-config",settings)
        (profile/".member-config").replace(config)
    print(f'3/3  设备已激活 · 单篇上限 {limit / 1048576:g} MiB。请删除收到的邀请文件。')
    print("设备授权截至（本地）",time.strftime("%Y-%m-%d %H:%M",time.localtime(info["expiresAt"]/1000)))
    finish(profile.parent,app,package,ask)


def launch_member(app,profile,settings):
    relay=settings['relay']
    folder=profile/'member-private'
    if (folder.is_symlink() or folder.stat().st_uid!=os.getuid() or folder.stat().st_mode & 0o077 or
        any((folder/p).is_symlink() or not (folder/p).is_file() or
            (folder/p).stat().st_mode & 0o077 for p in ('device','known_hosts'))):
        raise ValueError("invalid_install")
    if (not isinstance(relay,dict) or set(relay)!={"host","sshUser","sshPort","localPort","remotePort","hostKey"} or
        any(type(relay[k]) is not int or not 1<=relay[k]<=65535 for k in ('sshPort','localPort','remotePort')) or
        not re.fullmatch(PUBLIC,relay["hostKey"]) or not isinstance(relay['host'],str) or
        str(ipaddress.IPv4Address(relay['host']))!=relay['host'] or
        settings['endpoint']!=f'http://127.0.0.1:{relay["localPort"]}/' or
        (folder/'known_hosts').read_text().strip()!="paperbridge-member "+relay['hostKey']):
        raise ValueError("invalid_install")
    proc=open_forward(folder,relay,'device')
    try:
        child=subprocess.Popen(['/usr/bin/open','-W','-n',str(app),'--args','-no-remote','-profile',str(profile)])
        while child.poll() is None:
            try:
                child.wait(timeout=4)
            except subprocess.TimeoutExpired:
                if proc.poll() is not None:
                    try:
                        proc=open_forward(folder,relay,'device')
                    except ValueError as exc:
                        if str(exc)=='member_port_busy':
                            raise
                        time.sleep(10)
        if child.returncode:
            raise ValueError("invalid_install")
    finally:
        stop(proc)
