"""Interactive setup and reusable launch checks for a dedicated macOS profile."""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import urllib.error

from provision_profile import discover, group_list, member_port, private_json, provision, read_session

HERE = Path(__file__).resolve().parent
DEFAULT_APP = Path("/Applications/Zotero.app")
BUILDS = {("10.0.6", "20261007113827"), ("10.0.9", "20261110213110"), ("10.0.11", "20261216160235")}
HELP = {
    "bad_invitation": "邀请格式不正确，请选择管理员发送的原始邀请文件。",
    "invite_rejected": "邀请已使用、已撤销或成员权限已变更，请联系管理员。",
    "invite_expired": "邀请已过期，请联系管理员重新签发。",
    "member_connection": "专用连接失败，请核对网络及邀请有效性。若已激活，请管理员撤销旧设备后重新签发。",
    "member_port_busy": "本机连接端口被占用，请关闭其他成员实例并重试。",
    "deployment_mismatch": "端口连接到了其他文库。请核对成员文件与本机转发，原配置未改动。",
    "local_endpoint_required": "本机端口无效。请让管理员重新签发成员文件。",
    "unsafe_session_file": "请选择自己持有的普通会话文件，仅本人可读写（权限 600），不能使用链接。",
    "invalid_service_session": "请选管理员单独签发给本人的成员会话 JSON。",
    "invalid_service_info": "请管理员核对服务版本与权限。",
    "expired": "会话已过期，请向管理员申请续期。",
    "account_mismatch": "服务账号和会话不一致，请核对所选文件。",
    "group_not_authorized": "请管理员核对你的群组授权。",
    "invalid_group": "群组无效，请核对成员权限。",
    "unsupported_build": "请选受支持的官方 Zotero.app，核对版本、BuildID 和签名。",
    "root_must_be_empty": "目录已有内容，请使用原启动器或指定新的空目录。",
    "invalid_install": "安装文件或隔离标记不匹配，请保留原目录并检查安装包。",
    "wrong_addon": "插件与安装包不匹配，请重新核对下载包。",
    "connection": "请确认本机服务或 SSH 转发已就绪，核对端口后重试。",
    "cancelled": "已取消。",
}


def check_app(app):
    ini = app / "Contents/Resources/app/application.ini"
    if not ini.is_file() or not (app / "Contents/MacOS/zotero").is_file():
        raise ValueError("unsupported_build")
    fields = dict(line.split("=", 1) for line in ini.read_text().splitlines() if "=" in line)
    if (fields.get("Version"), fields.get("BuildID")) not in BUILDS:
        raise ValueError("unsupported_build")
    rule = '=anchor apple generic and identifier "org.zotero.zotero" and certificate leaf[subject.OU] = "8LAYR367YV"'
    result = subprocess.run(["/usr/bin/codesign", "--verify", "-R", rule, str(app)], capture_output=True)
    if result.returncode:
        raise ValueError("unsupported_build")
    return fields["Version"]


def pick(prompt, *, app=False):
    script = 'POSIX path of (choose file with prompt "' + prompt + '"'
    if app:
        script += ' of type {"com.apple.application-bundle"}'
    result = subprocess.run(["/usr/bin/osascript", "-e", script + ")"], text=True, capture_output=True)
    if result.returncode or not result.stdout.strip():
        raise ValueError("cancelled")
    return Path(result.stdout.rstrip("\n")).resolve() if app else Path(result.stdout.rstrip("\n"))


def mode(info, ask=input):
    grants = info["groups"]
    for n, grant in enumerate(grants, 1):
        print(f"  {n}. 群组 {grant['groupId']}  " + ("可发布" if grant["write"] else "只读"))
    if len(grants) == 1:
        chosen = grants[0]
    else:
        while True:
            choice = ask("选择一个群组序号，直接回车取消 > ").strip()
            if not choice:
                raise ValueError("cancelled")
            if choice in [str(i + 1) for i in range(len(grants))]:
                chosen = grants[int(choice) - 1]
                break
    auto = False
    if chosen["write"]:
        print("手动发布只传你选中的 PDF。自动发布会扫描该群组已有及新增的本地存储型 PDF。")
        auto = ask("直接回车使用手动发布，输入 AUTO 启用自动发布 > ").strip() == "AUTO"
    return chosen["groupId"], auto


def verify_install(root):
    if root.is_symlink() or root.stat().st_uid != os.getuid() or root.stat().st_mode & 0o077:
        raise ValueError("invalid_install")
    root = root.resolve()
    profile, data = root / "profile", root / "data"
    install = read_session(root / "paperbridge-install.json")
    marker = read_session(data / ".zgcs-isolated.json")
    config = read_session(profile / "group-cloud-sync.json")
    xpi = profile / "extensions/paperbridge@local.research.xpi"
    if (any(p.is_symlink() for p in (profile, data, xpi, xpi.parent)) or
            marker["profileDir"] != str(profile) or config["dataDir"] != str(data) or
            marker["profileId"] != config["profileId"] or install["profileId"] != marker["profileId"] or
            install["xpiSHA256"] != hashlib.sha256(xpi.read_bytes()).hexdigest()):
        raise ValueError("invalid_install")
    group_list(config["groupIds"])
    return Path(install["app"]), profile


def launch(root):
    app, profile = verify_install(root)
    check_app(app)
    config = read_session(profile / "group-cloud-sync.json")
    if config.get("relay"):
        from member_setup import launch_member
        print("PaperBridge 正在连接。使用期间请保留启动器窗口，退出 Zotero 后连接自动关闭。")
        return launch_member(app, profile, config)
    subprocess.run(["/usr/bin/open", "-n", str(app), "--args", "-no-remote", "-profile", str(profile)], check=True)


def setup(root, app, session_path, port, bundle, *, dry_run=False, ask=input):
    if not dry_run and (root.is_symlink() or (root.exists() and (not root.is_dir() or any(root.iterdir())))):
        raise ValueError("root_must_be_empty")
    package = json.loads((bundle / "package.json").read_bytes())
    xpi = bundle / ("PaperBridge-" + package["version"] + ".xpi")
    if xpi.is_symlink() or hashlib.sha256(xpi.read_bytes()).hexdigest() != package["xpiSHA256"]:
        raise ValueError("wrong_addon")
    print("1/3  已核对插件和 Zotero " + check_app(app))
    path = session_path or pick("选择管理员签发给本人的 PaperBridge 邀请文件")
    if path.suffix.lower() == ".paperbridge":
        from member_setup import install_invitation
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 16384 or path.stat().st_uid != os.getuid():
            raise ValueError("bad_invitation")
        if path.stat().st_nlink != 1:
            raise ValueError("bad_invitation")
        return install_invitation(json.loads(path.read_bytes()), root, app, xpi, package, ask, dry_run, finish)
    session = read_session(path)
    port = member_port(session, port)
    endpoint = f"http://127.0.0.1:{port}/"
    print(f"正在核对本机端口 {port}。若无法连接，请检查本机转发。")
    info, _, limit = discover(endpoint, session)
    if info.get("expiresAt"):
        until = datetime.datetime.fromtimestamp(info["expiresAt"] / 1000).strftime("%Y-%m-%d %H:%M")
        print("成员会话到期时间（本地）", until)
    print(f"2/3  已连接本机端口 {port}，账号 ID {info['userId']}，单文件上限 {limit / 1048576:g} MiB")
    if dry_run:
        print(f"已验证 {len(info['groups'])} 个群组，未写入文件。")
        return
    group, auto = mode(info, ask)
    print("3/3  新建独立环境", root, "\n群组", group, "·", "自动发布" if auto else "不自动发布")
    print("此实例所有群组的官方附件同步都会关闭。不会更改日常 Zotero 配置。")
    if ask("确认创建请输入 Y，直接回车取消 > ").strip().lower() != "y":
        raise ValueError("cancelled")
    profile = provision(root, endpoint, session, [group], xpi, manual_upload=not auto, fetch=lambda: info)
    finish(profile.parent, app, package, ask)


def finish(root, app, package, ask):
    tools = root / "tools"
    tools.mkdir(mode=0o700)
    for name in ("setup_macos.py", "provision_profile.py", "member_setup.py"):
        shutil.copyfile(HERE / name, tools / name)
    private_json(root / "paperbridge-install.json", {
        "profileId": read_session(root / "data/.zgcs-isolated.json")["profileId"],
        "app": str(app), "xpiSHA256": package["xpiSHA256"],
    })
    launcher = root / "Start-PaperBridge.command"
    launcher.write_text('#!/bin/sh\nset -eu\ncd "$(dirname "$0")"\nexec python3 -E -s -B tools/setup_macos.py --launch\n')
    launcher.chmod(0o700)
    verify_install(root)
    print("已完成。今后请双击", launcher)
    print("插件只会同步附件索引。打开文献时才下载 PDF，可在工具栏查看状态。")
    print("首次打开请到「设置 → 同步」登录同一账号，保持群组附件同步关闭。")
    print("邀请模式会在登录后自动启用。旧会话模式请同步后重开独立实例。")
    if ask("按回车立即打开，输入 N 稍后打开 > ").strip().lower() != "n":
        launch(root)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("member", nargs="?", type=Path, help="Private .paperbridge invitation or legacy member file")
    parser.add_argument("--root", type=Path)
    parser.add_argument("--app", type=Path)
    parser.add_argument("--port", type=int)
    parser.add_argument("--session-file", type=Path)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--launch", action="store_true")
    args = parser.parse_args()
    if args.launch:
        launch(HERE.parent)
        return
    member = args.session_file or args.member
    if not args.root and not member:
        member = pick("选择管理员签发给本人的 PaperBridge 邀请文件")
    invitation = member and member.suffix.lower() == ".paperbridge"
    root = (args.root or Path.home() / ("PaperBridge-Member" if invitation else "PaperBridge-Test")).absolute()
    if (root / "paperbridge-install.json").is_file() and not args.check:
        verify_install(root)
        print("已有独立环境。配置已保留，未使用新邀请。更换设备或重新登记请联系管理员。")
        if input("输入 Y 打开，回车退出 > ").strip().lower() == "y":
            launch(root)
        return
    app = args.app or DEFAULT_APP
    if not args.app:
        try:
            check_app(app)
        except ValueError:
            print("默认 Zotero 缺失或不受支持，请选用已核对的官方构建。")
            app = pick("选择官方 Zotero.app", app=True)
    setup(root, app.resolve(), member, args.port, HERE.parent, dry_run=args.check)


if __name__ == "__main__":
    try:
        main()
    except (Exception, KeyboardInterrupt) as err:
        code = str(err) if type(err) is ValueError and str(err) in HELP else "invalid_install"
        if isinstance(err, (KeyboardInterrupt, EOFError)):
            code = "cancelled"
        elif isinstance(err, urllib.error.HTTPError):
            code = "expired" if err.code == 401 else "group_not_authorized" if err.code == 403 else "connection"
        elif isinstance(err, (urllib.error.URLError, TimeoutError)):
            code = "connection"
        elif isinstance(err, json.JSONDecodeError):
            code = "invalid_service_session"
        print(f"[{code}] {HELP[code]}", file=sys.stderr)
        sys.exit(1)
