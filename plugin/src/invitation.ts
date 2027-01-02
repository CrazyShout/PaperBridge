import { stableVersion, versionHeader } from './client-version.ts';
import { GateError } from '../../shared/model.ts';
import { validateConfig, tokenDigest } from './state.ts';
import { Files } from './files.ts';
import type { Config, Host, RelayConfig } from './host.ts';
import { Transport } from './transport.ts';

export type Invitation = RelayConfig & {
  kind: 'paperbridge-invite-v1';
  inviteId: string;
  userId: string;
  groupId: string;
  code: string;
  write: boolean;
  deadline: number;
  storageNamespace: string;
  joinKey: string;
};
const expected =
  'code,deadline,groupId,host,hostKey,inviteId,joinKey,kind,localPort,remotePort,sshPort,sshUser,storageNamespace,userId,write';
const publicKey = /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export function checkInvitation(data: any, now = Date.now()): Invitation {
  if (
    !data ||
    Object.keys(data).sort().join(',') !== expected ||
    data.kind !== 'paperbridge-invite-v1' ||
    typeof data.write !== 'boolean' ||
    !Number.isSafeInteger(data.deadline) ||
    ![
      'userId',
      'groupId',
      'code',
      'host',
      'hostKey',
      'sshUser',
      'storageNamespace',
      'inviteId',
      'joinKey',
    ].every(
      (k) =>
        typeof data[k] === 'string' &&
        !/[\s\x00-\x1f]/.test(k === 'hostKey' ? data[k].replace(' ', '') : data[k]),
    ) ||
    !uuid.test(data.inviteId) ||
    !/^[0-9a-f]{64}$/.test(data.code) ||
    !/^[A-Za-z0-9+/]{300,1600}={0,2}$/.test(data.joinKey) ||
    !publicKey.test(data.hostKey) ||
    !/^[a-z_][a-z0-9_-]{0,31}$/.test(data.sshUser) ||
    data.sshUser === 'root' ||
    !publicIPv4(data.host) ||
    ![data.sshPort, data.remotePort, data.localPort].every(
      (n) => Number.isInteger(n) && n > 0 && n < 65536,
    ) ||
    data.remotePort < 1024 ||
    data.localPort < 1024 ||
    ![data.userId, data.groupId].every((s) => /^[1-9][0-9]{0,14}$/.test(s)) ||
    !/^[a-zA-Z0-9_-]{8,64}$/.test(data.storageNamespace)
  )
    throw new GateError('bad_invitation');
  if (data.deadline <= now) throw new GateError('invite_expired');
  return data;
}
function publicIPv4(host: string) {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some((n) => !/^(0|[1-9][0-9]{0,2})$/.test(n) || Number(n) > 255))
    return false;
  const [a, b, c] = parts.map(Number);
  return !(
    [0, 10, 127].includes(a) ||
    a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  );
}
export function boundGroup(h: Host, user: string, group: string) {
  const z = h.Zotero;
  if (String(z.Users.getCurrentUserID() || '') !== user) throw new GateError('account_changed');
  const id = z.Groups.getLibraryIDFromGroupID(Number(group));
  const lib = id && z.Libraries.get(id);
  if (
    !lib ||
    lib.libraryType !== 'group' ||
    lib.archived ||
    String(z.Groups.getGroupIDFromLibraryID(id)) !== group
  )
    throw new GateError('group_removed');
  return lib;
}
export function sshArgs(r: RelayConfig, identity: 'join' | 'device') {
  return [
    '-F',
    'none',
    '-NT',
    '-v',
    '-o',
    'BatchMode=yes',
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'IdentityAgent=none',
    '-o',
    'ForwardAgent=no',
    '-o',
    'GlobalKnownHostsFile=none',
    '-o',
    'UserKnownHostsFile=known_hosts',
    '-o',
    'HostKeyAlias=paperbridge-member',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'HostKeyAlgorithms=ssh-ed25519',
    '-o',
    'UpdateHostKeys=no',
    '-o',
    'ConnectTimeout=12',
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    '-i',
    identity,
    '-p',
    String(r.sshPort),
    '-L',
    '127.0.0.1:' + r.localPort + ':127.0.0.1:' + r.remotePort,
    r.sshUser + '@' + r.host,
  ];
}
// On Darwin OpenSSH closes Mozilla's inherited process sentinel at startup.
// A fixed supervisor owns that sentinel and watches for parent EOF. Arguments
// are positional only. No invitation value is parsed as shell code.
export const macSupervisor = [
  'exec 4<&0',
  '/usr/bin/ssh "$@" </dev/null 4<&- & child=$!',
  'trap \'kill "$child" 2>/dev/null || :\' TERM HUP INT',
  '(read -r unused <&4 || :; kill "$child" 2>/dev/null || :) & watcher=$!',
  'wait "$child"; status=$?',
  'kill "$watcher" 2>/dev/null || :',
  'wait "$watcher" 2>/dev/null || :',
  'exit "$status"',
].join('\n');
function engines(h: Host) {
  const { Subprocess } = h.ChromeUtils.importESModule('resource://gre/modules/Subprocess.sys.mjs');
  const environment = Object.fromEntries(
    Object.entries(Subprocess.getEnvironment()).filter(([k]) =>
      /^(SystemRoot|ProgramData|windir|temp|tmp|tmpdir|home|userprofile|localappdata|appdata|lang)$/i.test(k),
    ),
  );
  const bin = (name: 'ssh' | 'ssh-keygen') => {
    if (h.Services.appinfo.OS === 'Darwin') return '/usr/bin/' + name;
    const root = Object.entries(environment).find(([k]) => /^systemroot$/i.test(k))?.[1];
    if (
      h.Services.appinfo.OS !== 'WINNT' ||
      typeof root !== 'string' ||
      !/^[a-z]:\\[a-z0-9_ .-]+$/i.test(root)
    )
      throw new GateError('ssh_missing');
    return h.PathUtils.join(root, 'System32', 'OpenSSH', name + '.exe');
  };
  return async (name: 'ssh' | 'ssh-keygen', args: string[], dir: string) => {
    const command = bin(name);
    if (!(await h.IOUtils.exists(command))) throw new GateError('ssh_missing');
    // Zotero's Windows Subprocess joins empty argv entries without quotes.
    // Keep the passphrase explicitly empty in a fixed, argument-free command.
    // The native Windows argument encoder only handles /S/C and /C here.
    // No path from a user or invite is interpolated into a command string.
    if (name === 'ssh-keygen' && h.Services.appinfo.OS === 'WINNT') {
      const system32 = h.PathUtils.parent(h.PathUtils.parent(command));
      return Subprocess.call({
        command: h.PathUtils.join(system32, 'cmd.exe'),
        arguments: [
          '/S/C',
          '"%SystemRoot%\\System32\\OpenSSH\\ssh-keygen.exe" -q -t ed25519 -N "" -C PaperBridge -f device',
        ],
        environment,
        workdir: dir,
        stderr: 'pipe',
      }).catch(() => {
        throw new GateError('keygen_failed');
      });
    }
    const supervise = h.Services.appinfo.OS === 'Darwin' && name === 'ssh';
    return Subprocess.call({
      command: supervise ? '/bin/sh' : command,
      arguments: supervise ? ['-c', macSupervisor, 'PaperBridge', ...args] : args,
      environment,
      workdir: dir,
      stderr: 'pipe',
    }).catch(() => {
      throw new GateError('member_spawn');
    });
  };
}
export async function runKeygen(h: Host, dir: string) {
  const p = await engines(h)(
    'ssh-keygen',
    ['-q', '-t', 'ed25519', '-N', '', '-C', 'PaperBridge', '-f', 'device'],
    dir,
  );
  const timer = h.setTimeout(() => void p.kill().catch(() => {}), 20000);
  try {
    try {
      await p.stdin.close();
    } catch (e: any) {
      // Gecko may have already closed the input pipe of a fast, noninteractive
      // child. Only that EOF is benign. Still require exit 0 and a valid key.
      const { Subprocess } = h.ChromeUtils.importESModule('resource://gre/modules/Subprocess.sys.mjs');
      if (!Number.isInteger(Subprocess.ERROR_END_OF_FILE) || e?.errorCode !== Subprocess.ERROR_END_OF_FILE)
        throw new GateError('keygen_failed');
    }
    const { exitCode } = await p.wait();
    if (exitCode !== 0) throw new GateError('keygen_failed');
    const pub = (await h.IOUtils.readUTF8(h.PathUtils.join(dir, 'device.pub')))
      .trim()
      .split(' ')
      .slice(0, 2)
      .join(' ');
    if (!publicKey.test(pub)) throw new GateError('keygen_failed');
    return pub;
  } finally {
    h.clearTimeout(timer);
    await p.kill().catch(() => {});
  }
}
export function privateDir(h: Host) {
  return h.PathUtils.join(h.Zotero.Profile.dir, 'paperbridge');
}
export function memberPaths(h: Host, c: Config) {
  const dir = privateDir(h);
  if (!uuid.test(c.profileId)) throw new GateError('invalid_config');
  return {
    dir,
    deviceDir: h.PathUtils.join(dir, c.profileId),
    binding: h.PathUtils.join(dir, 'binding.json'),
  };
}
export function checkBinding(h: Host, c: Config) {
  validateConfig(c, h.Zotero.DataDirectory.dir);
  if (
    c.daily !== true ||
    c.autoUpload !== false ||
    !c.relay?.sshUser ||
    !publicIPv4(c.relay.host) ||
    c.maxBytes > 104857600 ||
    c.relay.sshUser.trim() !== c.relay.sshUser ||
    c.relay.hostKey.trim() !== c.relay.hostKey ||
    !/^[0-9a-f]{64}$/.test(c.sessionToken || '') ||
    Object.keys(c.standardHashes).length
  )
    throw new GateError('invalid_config');
}
async function writeNew(h: Host, path: string, text: string) {
  await h.IOUtils.writeUTF8(path, text, { mode: 'create', flush: true });
  if (h.Services.appinfo.OS !== 'WINNT') await h.IOUtils.setPermissions(path, 0o600);
}
export class MemberLink {
  private child?: any;
  private opening?: Promise<void>;
  private closed = false;
  constructor(
    private h: Host,
    private c: Config,
    private identity: 'join' | 'device' = 'device',
  ) {}
  ensure() {
    if (this.closed) throw new GateError('plugin_stopped');
    boundGroup(this.h, this.c.expectedUserId, this.c.groupIds[0]);
    if (this.opening) return this.opening;
    if (this.child && this.child.exitCode == null) return Promise.resolve();
    this.opening = this.open().finally(() => {
      this.opening = undefined;
    });
    return this.opening;
  }
  private async open() {
    const h = this.h,
      c = this.c,
      r = c.relay!;
    checkBinding(h, c);
    const { deviceDir } = memberPaths(h, c);
    const files = new Files(h, c.maxBytes);
    for (const leaf of [this.identity, 'known_hosts']) {
      const file = h.PathUtils.join(deviceDir, leaf);
      await files.noLinks(file, h.Zotero.Profile.dir);
      if ((await h.IOUtils.stat(file)).type !== 'regular') throw new GateError('invalid_config');
    }
    if (
      (await h.IOUtils.readUTF8(h.PathUtils.join(deviceDir, 'known_hosts'))) !==
      'paperbridge-member ' + r.hostKey + '\n'
    )
      throw new GateError('invalid_config');
    if (this.closed) throw new GateError('plugin_stopped');
    const p = await engines(h)('ssh', sshArgs(r, this.identity), deviceDir);
    this.child = p;
    let ready = false;
    const exited = p.wait().then(() => {
      if (this.child === p) this.child = undefined;
    });
    let buf = '';
    const timer = h.setTimeout(() => {
      if (!ready) void p.kill().catch(() => {});
    }, 18000);
    try {
      if (this.closed) throw new GateError('plugin_stopped');
      if (h.Services.appinfo.OS !== 'Darwin') await p.stdin.close();
      // Only our own pinned SSH process may signal readiness. A different local
      // listener must never receive the invitation or a bearer token.
      const decode = new TextDecoder();
      while (!ready) {
        const chunk = decode.decode(new Uint8Array(await p.stderr.read()), { stream: true });
        if (!chunk)
          throw new GateError(
            /bad permissions|UNPROTECTED PRIVATE KEY|Permissions .* too open/i.test(buf)
              ? 'key_access'
              : /Host key verification failed|host key has changed/i.test(buf)
                ? 'member_pin'
                : /Permission denied|No more authentication methods/i.test(buf)
                  ? 'member_denied'
                  : /load key|no such identity/i.test(buf)
                    ? 'member_key'
                    : /Connection timed out|Operation timed out/i.test(buf)
                      ? 'member_timeout'
                      : /Connection closed|reset by peer|refused/i.test(buf)
                        ? 'member_interrupted'
                        : 'member_forward',
          );
        buf = (buf + chunk).slice(-8192);
        if (/Address already in use|cannot listen to port|Could not request local forwarding/i.test(buf))
          throw new GateError('member_port_busy');
        ready =
          buf.includes('Local forwarding listening on 127.0.0.1 port ' + r.localPort + '.') &&
          /Entering interactive session|channel \d+: new port-listener/.test(buf);
      }
      void (async () => {
        while ((await p.stderr.read()).byteLength) {
          /* discard private diagnostics */
        }
      })().catch(() => {});
      if (this.closed || this.child !== p || p.exitCode != null) throw new GateError('member_connection');
      boundGroup(h, c.expectedUserId, c.groupIds[0]);
    } catch (e) {
      await p.kill(2500).catch(() => {});
      await exited;
      if (e instanceof GateError) throw e;
      throw new GateError('member_process');
    } finally {
      h.clearTimeout(timer);
    }
  }
  async close() {
    this.closed = true;
    if (this.child) await this.child.kill(2500).catch(() => {});
    await this.opening?.catch(() => {});
  }
}

export type ServerProfile = {
  kind: 'paperbridge-server-v2';
  mode: 'baidu-openlist';
  siteId: string;
  origin: string;
  groupId: string;
  storageNamespace: string;
  hostKey: string;
};
export function checkServerProfile(x: any): ServerProfile {
  if (
    !x ||
    Object.keys(x).sort().join(',') !== 'groupId,hostKey,kind,mode,origin,siteId,storageNamespace' ||
    !Object.values(x).every((v) => typeof v === 'string' && !/[\r\n]/.test(v)) ||
    x.kind !== 'paperbridge-server-v2' ||
    x.mode !== 'baidu-openlist' ||
    !uuid.test(x.siteId) ||
    !/^[1-9][0-9]{0,14}$/.test(x.groupId) ||
    !publicKey.test(x.hostKey) ||
    !/^[a-zA-Z0-9_-]{8,64}$/.test(x.storageNamespace) ||
    !/^https:\/\/[a-z0-9.-]+(?::[1-9]\d{0,4})?$/.test(x.origin)
  )
    throw new GateError('bad_server');
  try {
    const origin = new URL(x.origin);
    const host = origin.hostname;
    if (origin.origin !== x.origin || (!publicIPv4(host) && !/^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(host))
        || host.endsWith('.localhost') || host.endsWith('.local')) throw Error();
  } catch {
    throw new GateError('bad_server');
  }
  return x;
}
export type Directory = { kind: 'paperbridge-groups-v1'; groups: ServerProfile[] };
export function checkDirectory(x: any): Directory {
  if (x?.kind !== 'paperbridge-groups-v1' || Object.keys(x).sort().join() !== 'groups,kind' ||
      !Array.isArray(x.groups) || !x.groups.length || x.groups.length > 16)
    throw new GateError('bad_server');
  const groups = Array.from(x.groups, checkServerProfile);
  if (new Set(groups.map(s => s.groupId)).size !== groups.length) throw new GateError('bad_server');
  return { kind: 'paperbridge-groups-v1', groups };
}
export function parseProfile(x: any): ServerProfile | Directory | Invitation {
  if (x?.kind === 'paperbridge-groups-v1') return checkDirectory(x);
  return x?.kind === 'paperbridge-server-v2' ? checkServerProfile(x) : checkInvitation(x);
}
export async function chooseInvite(h: Host, win: any) {
  const { FilePicker } = h.ChromeUtils.importESModule('chrome://zotero/content/modules/filePicker.mjs');
  const picker = new FilePicker();
  picker.init(win, '选择 PaperBridge 服务器设置或个人邀请', picker.modeOpen);
  picker.appendFilter('PaperBridge 设置与邀请', '*.paperbridge');
  if ((await picker.show()) !== picker.returnOK) return;
  const path = picker.file,
    io = h.IOUtils;
  if (!/\.paperbridge$/i.test(path) || h.Zotero.File.pathToFile(path).isSymlink())
    throw new GateError('bad_invitation');
  const st = await io.stat(path);
  if (st.type !== 'regular' || st.size > 16384) throw new GateError('bad_invitation');
  let data;
  try {
    data = JSON.parse(new TextDecoder().decode(await io.read(path, { maxBytes: 16384 })));
  } catch {
    throw new GateError('bad_invitation');
  }
  return parseProfile(data);
}

export async function enrollDevice(h: Host, win: any, invite: Invitation, active: () => boolean) {
  const { IOUtils: io, PathUtils: p, Zotero: z } = h;
  checkInvitation(invite);
  const { host, hostKey, sshPort, sshUser, localPort, remotePort, userId, groupId, storageNamespace } =
    invite;
  const check = () => {
    if (!active()) throw new GateError('plugin_stopped');
    return boundGroup(h, userId, groupId);
  };
  const lib = check();
  if (z.Sync.Runner.syncInProgress) throw new GateError('sync_busy');
  const prompt = h.Services.prompt;
  if (
    !prompt.confirm(
      win,
      'PaperBridge · 导入邀请',
      '群组　' +
        lib.name +
        '（' +
        groupId +
        '）\n账号 ID　' +
        userId +
        '\n权限　' +
        (invite.write ? '下载和发布，新增附件按群组策略上传' : '仅下载') +
        '\n\n仅此群组的附件传输将由 PaperBridge 接管。个人文库和其他群组保持原设置。' +
        '\n服务可读取共享附件。确认邀请来自可信的群组管理员，并激活此电脑？',
    )
  )
    return;
  checkInvitation(invite);
  check();
  let privateKey = '';
  try {
    privateKey = win.atob(invite.joinKey);
  } catch {
    throw new GateError('bad_invitation');
  }
  if (
    !/^-----BEGIN OPENSSH[ ]PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+-----END OPENSSH[ ]PRIVATE KEY-----\n?$/.test(
      privateKey,
    )
  )
    throw new GateError('bad_invitation');
  const token = Array.from(win.crypto.getRandomValues(new win.Uint8Array(32)) as Uint8Array, (value) =>
    value.toString(16).padStart(2, '0'),
  ).join('');
  const config: Config = {
    daily: true,
    inviteId: invite.inviteId,
    schemaVersion: 1,
    profileId: h.Services.uuid.generateUUID().toString().slice(1, -1),
    dataDir: z.DataDirectory.dir,
    storageNamespace,
    groupIds: [groupId],
    expectedUserId: userId,
    autoUpload: false,
    endpoint: 'http://127.0.0.1:' + localPort + '/',
    sessionToken: token,
    standardHashes: {},
    maxBytes: 104857600,
    relay: { host, hostKey, sshPort, sshUser, localPort, remotePort },
  };
  checkBinding(h, config);
  const { dir, deviceDir, binding } = memberPaths(h, config);
  const files = new Files(h, config.maxBytes);
  await files.noLinks(dir, z.Profile.dir);
  await io.makeDirectory(dir, { permissions: 0o700, ignoreExisting: true });
  await files.noLinks(dir, z.Profile.dir);
  if (await io.exists(binding)) throw new GateError('already_configured');
  const finish = async (config: Config, pending: string) => {
    const link = new MemberLink(h, config);
    const transport = new Transport(h, config, () => link.ensure());
    try {
      await transport.validateConnection(true);
      const info = transport.session;
      if (
        !info?.boundReads ||
        !info.publicationIndex ||
        !info.attachmentFormats?.includes('text/html') ||
        !info.attachmentFormats.includes('image/png') ||
        info.groups.length !== 1 ||
        info.groups[0].groupId !== groupId ||
        info.groups[0].write !== invite.write ||
        !info.maxBytes ||
        info.maxBytes > 104857600
      )
        throw new GateError('invite_rejected');
      config.maxBytes = info.maxBytes;
      await io.writeUTF8(pending, JSON.stringify(config), {
        mode: 'overwrite',
        flush: true,
        tmpPath: pending + '.tmp',
      });
      if (h.Services.appinfo.OS !== 'WINNT') await io.setPermissions(pending, 0o600);
    } finally {
      transport.close();
      await link.close();
    }
    check();
    await io.move(pending, binding, { noOverwrite: true });
    return config;
  };
  // Match only a pending activation of this exact invitation in the current
  // profile. Never reuse a different device, host or group during a retry.
  let selected = config;
  let retry = false;
  for (const name of await io.getChildren(dir)) {
    if (!uuid.test(p.filename(name))) continue;
    const saved = p.join(name, 'pending.json');
    if (!(await io.exists(saved))) continue;
    await files.noLinks(saved, dir);
    const prior = await io.readJSON(saved);
    if (prior?.inviteId !== invite.inviteId) continue;
    checkBinding(h, prior);
    if (
      prior.profileId !== p.filename(name) ||
      prior.expectedUserId !== userId ||
      prior.groupIds[0] !== groupId ||
      prior.storageNamespace !== storageNamespace ||
      JSON.stringify(prior.relay) !== JSON.stringify(config.relay)
    )
      throw new GateError('invalid_config');
    try {
      return await finish(prior, saved);
    } catch (error) {
      // A failed delivery before the server received the POST leaves the
      // original invitation unspent. Re-send only after an explicit device
      // denial. Use the same public key and token even on ambiguous delivery.
      if (!(error instanceof GateError) || error.code !== 'member_denied') throw error;
    }
    check();
    selected = prior;
    retry = true;
    break;
  }
  const targetDir = retry ? memberPaths(h, selected).deviceDir : deviceDir;
  if (!retry) await io.makeDirectory(targetDir, { permissions: 0o700, ignoreExisting: false });
  const file = (leaf: string) => p.join(targetDir, leaf);
  const pending = file('pending.json'),
    join = file('join');
  const bootstrap = new MemberLink(h, selected, 'join');
  let submitted = false;
  let wroteJoin = false;
  try {
    if (!retry) await writeNew(h, file('known_hosts'), 'paperbridge-member ' + hostKey + '\n');
    await writeNew(h, join, privateKey);
    wroteJoin = true;
    privateKey = '';
    if (retry) await files.noLinks(file('device.pub'), targetDir);
    const device = retry
      ? (await io.readUTF8(file('device.pub'))).trim().split(' ').slice(0, 2).join(' ')
      : await runKeygen(h, targetDir);
    if (!publicKey.test(device)) throw new GateError('invalid_config');
    check();
    for (let attempt = 0; ; attempt++) {
      try {
        await bootstrap.ensure();
        break;
      } catch (e: any) {
        if (attempt >= 1 || !['member_interrupted', 'member_timeout'].includes(e.code)) throw e;
        check();
        await new Promise((resolve) => h.setTimeout(resolve, 1000));
      }
    }
    check();
    checkInvitation(invite);
    if (z.Sync.Runner.syncInProgress) throw new GateError('sync_busy');
    // Persist the fresh *device* secret first, never the one-use code. A lost
    // acknowledgement can be checked via the device key before trying to redeem again.
    if (!retry) await writeNew(h, pending, JSON.stringify(selected));
    const abort = new win.AbortController();
    const timer = h.setTimeout(() => abort.abort(), 45000);
    try {
      check();
      submitted = true;
      const res = await fetch(selected.endpoint + 'v1/activate', {
        method: 'POST',
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        signal: abort.signal,
        headers: { ...versionHeader(h.pluginVersion), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId,
          groupId,
          storageNamespace,
          code: invite.code,
          device,
          bearerHash: tokenDigest(h, selected.sessionToken!),
        }),
      });
      if (!res.ok) {
        if (res.status === 426) {
          submitted = false;
          await res.body?.cancel().catch(()=>{});
          const e = new GateError('update_required',300000);
          const minimum = res.headers.get('X-PaperBridge-Minimum');
          if (stableVersion(minimum)) e.minimum = minimum;
          throw e;
        }
        if ([400, 401, 403, 409].includes(res.status)) submitted = false;
        throw new GateError('invite_rejected');
      }
      await res.body?.cancel().catch(() => {});
    } catch (e) {
      if (e instanceof GateError) throw e;
    } finally {
      h.clearTimeout(timer);
      await bootstrap.close();
    }
    check();
    return await finish(selected, pending);
  } finally {
    await bootstrap.close();
    if (wroteJoin) await io.remove(join, { ignoreAbsent: true });
    if (!submitted && !retry) {
      // Only remove files created by this setup attempt.
      for (const leaf of ['device.pub', 'device', 'known_hosts', 'pending.json'])
        await io.remove(file(leaf), { ignoreAbsent: true });
      await io.remove(deviceDir, { ignoreAbsent: true }).catch(() => {});
    }
  }
}
