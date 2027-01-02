import { meets, stableVersion, versionHeader } from './client-version.ts';
import { saveTeamPackage } from './join.ts';
import { openIdentity, type WaitForIdentity } from './account-login.ts';
import { GateError } from '../../shared/model.ts';
import { Files } from './files.ts';
import type { Host, Config } from './host.ts';
import { tokenDigest } from './state.ts';
import { Transport } from './transport.ts';
import {
  boundGroup,
  checkBinding,
  checkServerProfile,
  privateDir,
  MemberLink,
  runKeygen,
  type ServerProfile,
} from './invitation.ts';

export const names = { reader: '只读成员', member: '组员', admin: '管理员', owner: '主管理员' } as const;
export const roles = ['reader', 'member', 'admin'] as const;
export type Role = (typeof roles)[number];
export type Contact = { name: string; email: string; requested: Role };
type Pending = {
  server: ServerProfile;
  profileId: string;
  userId: string;
  token: string;
  receipt: string;
  device: string;
  form: Contact;
  submitted: boolean;
  status: string;
  created: number;
  restoreOnly?: true;
  accountRecovery?: boolean;
};
const guid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const terminal = ['expired', 'rejected', 'cancelled', 'revoked'];
export function validForm(form: Contact) {
  if (
    !form ||
    typeof form.name !== 'string' ||
    !form.name.trim() ||
    form.name !== form.name.trim() ||
    form.name.length > 80 ||
    /[\p{C}<>]/u.test(form.name) ||
    typeof form.email !== 'string' ||
    form.email.length > 200 ||
    !/^[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(form.email) ||
    !roles.includes(form.requested)
  )
    throw new GateError('invalid_application');
}
type Action = 'apply' | 'status' | 'cancel' | 'account-start' | 'account-finish';
type Proof = { oauthToken: string; verifier: string };
async function api(
  h: Host,
  pending: Pending,
  action: Action,
  proof?: Proof,
  includeVersion = false,
): Promise<any> {
  const { server: s, profileId: requestId, userId, token, device, form } = pending;
  const id = { siteId: s.siteId, groupId: s.groupId, requestId };
  const apply = action === 'apply';
  const account = action === 'account-start' || action === 'account-finish';
  if (apply && pending.restoreOnly) throw new GateError('invalid_application');
  const material =
    apply || account
      ? {
          ...id,
          userId,
          requested: form.requested,
          device,
          bearerHash: tokenDigest(h, token),
        }
      : undefined;
  const body = account
    ? { ...material, action, ...proof }
    : apply
      ? { ...material, name: form.name, email: form.email }
      : { ...id, action };
  const abort = new (h.Zotero.getMainWindow().AbortController)();
  const timer = h.setTimeout(() => abort.abort(), 40000);
  try {
    const r = await fetch(s.origin + '/paperbridge/v1/' + (apply ? 'apply' : 'receipt'), {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      headers: {
        ...versionHeader(h.pluginVersion),
        Authorization: 'Bearer ' + pending.receipt,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(includeVersion || account ? { ...body, clientVersion: h.pluginVersion } : body),
      signal: abort.signal,
    });
    if (!r.ok) {
      await r.body?.cancel().catch(() => {});
      if (r.status === 426) {
        const minimum = r.headers.get('X-PaperBridge-Minimum');
        // Pre-0.19 allowlisted reverse proxies may strip the new header.
        // Only a 426 from the group can opt in to a single idempotent retry
        // with the same request ID. Never change the body sent to old servers.
        if (
          !includeVersion &&
          !account &&
          meets(h.pluginVersion, minimum) &&
          String(h.Zotero.Users.getCurrentUserID() || '') === userId
        )
          return api(h, pending, action, undefined, true);
        const e = new GateError('update_required', 300000);
        if (stableVersion(minimum)) e.minimum = minimum;
        throw e;
      }
      if (account && [400, 403, 404].includes(r.status)) {
        if (action === 'account-start' && r.status !== 403) throw new GateError('identity_disabled');
        throw new GateError(r.status === 404 ? 'account_not_approved' : 'identity_denied');
      }
      const retry = Number(r.headers?.get('Retry-After'));
      if (account && r.status === 503 && retry > 0)
        throw new GateError('identity_busy', Math.min(120, Math.ceil(retry)) * 1000);
      throw new GateError(
        (
          {
            400: 'invalid_application',
            401: 'permission_denied',
            403: 'permission_denied',
            404: apply ? 'membership_disabled' : 'request_missing',
            409: 'application_conflict',
            429: 'application_limit',
          } as Record<number, string>
        )[r.status] ?? 'approval_offline',
        Number.isSafeInteger(retry) && retry > 0 ? Math.min(3600, retry) * 1000 : undefined,
      );
    }
    const stream = r.body?.getReader();
    if (!stream) throw new GateError('invalid_receipt');
    const decoder = new TextDecoder();
    let size = 0,
      text = '';
    try {
      for (;;) {
        const { value, done } = await stream.read();
        if (done) break;
        if ((size += value.length) > 4096) throw new GateError('invalid_receipt');
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      await stream.cancel().catch(() => {});
    }
    const data = JSON.parse(text + decoder.decode());
    if (
      action === 'account-start' &&
      data?.kind === 'paperbridge-identity-v1' &&
      data.requestId === requestId &&
      typeof data.oauthToken === 'string' &&
      /^[A-Za-z0-9._~-]{12,256}$/.test(data.oauthToken)
    )
      return { oauthToken: data.oauthToken };
    if (
      !data ||
      (account && data.status !== 'approved') ||
      data.kind !== 'paperbridge-receipt-v2' ||
      data.requestId !== requestId ||
      data.siteId !== s.siteId ||
      data.userId !== userId ||
      data.groupId !== s.groupId ||
      data.requested !== form.requested ||
      !['pending', 'approved', ...terminal].includes(data.status)
    )
      throw new GateError('invalid_receipt');
    return data;
  } catch (e) {
    if (e instanceof GateError) throw e;
    throw new GateError('approval_offline');
  } finally {
    h.clearTimeout(timer);
  }
}

// Keep per-device credentials in the profile. Neither the submitted file nor
// the public receipt ever includes a usable login token.
export class Application {
  private dir: string;
  private path: string;
  private files: Files;
  private row?: Pending;
  private closed?: {
    userId: string;
    group: string;
    role: Role;
    status: string;
    created: number;
    submitted: boolean;
    device: string;
    code: string;
    restoreOnly?: boolean;
    accountRecovery?: boolean;
  };
  private busy = false;
  grantedRole?: Role;
  constructor(
    private h: Host,
    private active: () => boolean,
  ) {
    this.dir = privateDir(h);
    this.path = h.PathUtils.join(this.dir, 'request.json');
    this.files = new Files(h, 104857600);
  }
  private live(row: Pending) {
    if (!this.active()) throw new GateError('plugin_stopped');
    boundGroup(this.h, row.userId, row.server.groupId);
  }
  get pending() {
    return !!this.row && !terminal.includes(this.row.status);
  }
  get needsIdentity() {
    return this.row?.status === 'identity';
  }
  get current() {
    const row = this.row;
    const userId = String(this.h.Zotero.Users.getCurrentUserID());
    if (!row) return this.closed?.userId === userId ? this.closed : undefined;
    if (row.userId !== userId) return;
    return {
      code: tokenDigest(
        this.h,
        [
          row.server.siteId,
          row.server.groupId,
          row.userId,
          row.profileId,
          row.form.requested,
          row.device,
          tokenDigest(this.h, row.token),
        ].join('\n'),
      )
        .slice(0, 10)
        .toUpperCase(),
      userId: row.userId,
      role: row.form.requested,
      group: row.server.groupId,
      status: row.status,
      restoreOnly: !!row.restoreOnly,
      accountRecovery: row.accountRecovery,
      device: row.profileId.slice(0, 8),
      submitted: row.submitted,
      created: row.created,
    };
  }
  private async write(path: string, data: string, create = false) {
    const { IOUtils: io, Services } = this.h;
    await this.files.noLinks(path, this.h.Zotero.Profile.dir);
    await this.files.noLinks(path + '.tmp', this.h.Zotero.Profile.dir);
    await io.writeUTF8(path, data, {
      mode: create ? 'create' : 'overwrite',
      flush: true,
      ...(create ? {} : { tmpPath: path + '.tmp' }),
    });
    if (Services.appinfo.OS !== 'WINNT') await io.setPermissions(path, 0o600);
  }
  async restore() {
    const io = this.h.IOUtils;
    if (!(await io.exists(this.path))) return;
    await this.files.noLinks(this.path, this.h.Zotero.Profile.dir);
    if ((await io.stat(this.path)).size > 16384) throw new GateError('invalid_config');
    const stored = await io.readJSON(this.path);
    if (stored?.closed && terminal.includes(stored.status) && roles.includes(stored.requested)) {
      this.closed = {
        userId: stored.userId,
        role: stored.requested,
        group: stored.groupId,
        status: stored.status,
        created: stored.created,
        submitted: true,
        device: '',
        code: '',
      };
      return;
    }
    const r: Pending = stored;
    checkServerProfile(r.server);
    if (typeof r.submitted !== 'boolean' || !r.form || !roles.includes(r.form.requested))
      throw new GateError('invalid_config');
    if (
      r.restoreOnly !== undefined &&
      (r.restoreOnly !== true ||
        !r.submitted ||
        r.form.requested !== 'member' ||
        !['identity', 'resolving', 'approved'].includes(r.status))
    )
      throw new GateError('invalid_config');
    if (!r.submitted) validForm(r.form);
    if (
      !guid.test(r.profileId) ||
      ![
        'pending',
        'sending',
        'approved',
        ...terminal,
        ...(r.restoreOnly ? ['identity', 'resolving'] : []),
      ].includes(r.status) ||
      ![r.receipt, r.token].every((v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)) ||
      typeof r.userId !== 'string' ||
      !/^[1-9][0-9]{0,14}$/.test(r.userId) ||
      typeof r.device !== 'string' ||
      !/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/.test(r.device)
    )
      throw new GateError('invalid_config');
    this.row = r;
  }
  private async prepare(server: ServerProfile, form: Contact, restoring = false) {
    if (this.busy || this.pending) throw new GateError('pending_application');
    this.busy = true;
    try {
      checkServerProfile(server);
      if (!restoring) validForm(form);
      const h = this.h,
        z = h.Zotero,
        win = z.getMainWindow(),
        io = h.IOUtils,
        p = h.PathUtils;
      const userId = String(z.Users.getCurrentUserID() || '');
      if (!userId) throw new GateError('sign_in_first');
      boundGroup(h, userId, server.groupId);
      const profileId = h.Services.uuid.generateUUID().toString().slice(1, -1);
      if (!guid.test(profileId)) throw new GateError('invalid_config');
      const secret = () =>
        Array.from(win.crypto.getRandomValues(new win.Uint8Array(32)) as Uint8Array, (b) =>
          b.toString(16).padStart(2, '0'),
        ).join('');
      await this.files.noLinks(this.dir, z.Profile.dir);
      await io.makeDirectory(this.dir, { permissions: 0o700, ignoreExisting: true });
      await this.files.noLinks(this.dir, z.Profile.dir);
      if (await io.exists(p.join(this.dir, 'binding.json'))) throw new GateError('already_configured');
      const folder = p.join(this.dir, profileId);
      await io.makeDirectory(folder, { permissions: 0o700, ignoreExisting: false });
      await this.files.noLinks(folder, z.Profile.dir);
      const device = await runKeygen(h, folder);
      await this.write(p.join(folder, 'known_hosts'), 'paperbridge-member ' + server.hostKey + '\n', true);
      const r: Pending = {
        userId,
        server,
        form,
        device,
        profileId,
        token: secret(),
        receipt: secret(),
        created: Date.now(),
        status: restoring ? 'identity' : 'sending',
        submitted: restoring,
        ...(restoring ? { restoreOnly: true as const } : {}),
      };
      this.live(r);
      await this.write(this.path, JSON.stringify(r), !this.row && !this.closed);
      this.row = r;
      this.closed = undefined;
    } finally {
      this.busy = false;
    }
  }
  async submit(server: ServerProfile, form: Contact) {
    await this.prepare(server, form);
    return this.poll();
  }
  async recover(server: ServerProfile | undefined, waiting: WaitForIdentity) {
    if (server) await this.prepare(server, { name: '', email: '', requested: 'member' }, true);
    return this.poll(false, waiting);
  }
  async poll(cancel = false, waiting?: WaitForIdentity): Promise<Config | undefined> {
    if (this.busy || !this.row || !this.pending) return;
    this.busy = true;
    try {
      const h = this.h,
        r = this.row,
        s = r.server;
      this.live(r);
      let response;
      try {
        if (waiting) {
          if (r.form.requested === 'admin' || !r.submitted || !['pending', 'identity'].includes(r.status))
            throw new GateError('invalid_application');
          const start = await api(h, r, 'account-start');
          this.live(r);
          if (start.kind !== 'paperbridge-receipt-v2') {
            const verifier = await openIdentity(h, start.oauthToken, () => this.live(r), waiting);
            this.live(r);
            // A lost response may mean the server has already granted access.
            // Only retry /receipt. Never turn recovery into a manual application.
            if (r.restoreOnly) {
              await this.write(this.path, JSON.stringify({ ...r, status: 'resolving' }));
              r.status = 'resolving';
            }
            this.live(r);
            response = await api(h, r, 'account-finish', { oauthToken: start.oauthToken, verifier });
          } else response = start;
        } else if (r.status === 'identity') {
          if (!cancel) return;
          response = { status: 'cancelled' };
        } else response = await api(h, r, cancel ? 'cancel' : r.submitted ? 'status' : 'apply');
      } catch (error: any) {
        if (
          !cancel &&
          r.restoreOnly &&
          r.status === 'resolving' &&
          ['request_missing', 'identity_denied', 'account_not_approved', 'identity_busy'].includes(error.code)
        ) {
          this.live(r);
          await this.write(this.path, JSON.stringify({ ...r, status: 'identity' }));
          r.status = 'identity';
          if (error.code === 'request_missing') return;
        }
        if (!(cancel && error.code === 'request_missing')) throw error;
        response = { status: 'cancelled' };
      }
      this.live(r);
      const folder = h.PathUtils.join(this.dir, r.profileId);
      if (terminal.includes(response.status)) {
        // Retain a status message, no contact information, after a terminal decision.
        await this.write(
          this.path,
          JSON.stringify({
            profileId: r.profileId,
            userId: r.userId,
            status: response.status,
            groupId: s.groupId,
            requested: r.form.requested,
            created: r.created,
            closed: true,
          }),
        );
        this.row = undefined;
        await this.restore();
        for (const file of ['device', 'device.pub', 'known_hosts', 'approved.json']) {
          const path = h.PathUtils.join(folder, file);
          await this.files.noLinks(path, h.Zotero.Profile.dir);
          await h.IOUtils.remove(path, { ignoreAbsent: true }).catch(() => {});
        }
        await h.IOUtils.remove(folder, { ignoreAbsent: true }).catch(() => {});
        return;
      }
      if (r.restoreOnly && response.status !== 'approved') throw new GateError('invalid_receipt');
      const accountRecovery = response.accountRecovery === 1;
      if (!r.submitted || r.status !== response.status || accountRecovery !== r.accountRecovery) {
        // Only an unacknowledged submission needs contact data for a retry.
        const updated = {
          ...r,
          submitted: true,
          status: response.status,
          accountRecovery,
          form: { name: '', email: '', requested: r.form.requested },
        };
        await this.write(this.path, JSON.stringify(updated));
        Object.assign(r, updated);
      }
      if (r.status !== 'approved') return;
      const relay = response.relay;
      if (
        !relay ||
        relay.hostKey !== s.hostKey ||
        s.storageNamespace !== response.storageNamespace ||
        !roles.includes(response.role) ||
        roles.indexOf(response.role) > roles.indexOf(r.form.requested) ||
        !Number.isSafeInteger(response.maxBytes) ||
        response.maxBytes < 8 ||
        response.maxBytes > 104857600
      )
        throw new GateError('invalid_receipt');
      if (h.Zotero.Sync.Runner.syncInProgress) throw new GateError('sync_busy');
      const config: Config = {
        schemaVersion: 1,
        daily: true,
        profileId: r.profileId,
        inviteId: r.profileId,
        expectedUserId: r.userId,
        dataDir: h.Zotero.DataDirectory.dir,
        storageNamespace: s.storageNamespace,
        groupIds: [s.groupId],
        standardHashes: {},
        relay,
        autoUpload: false,
        maxBytes: response.maxBytes,
        endpoint: 'http://127.0.0.1:' + relay.localPort + '/',
        sessionToken: r.token,
      };
      checkBinding(h, config);
      const link = new MemberLink(h, config);
      const transport = new Transport(h, config, () => link.ensure());
      try {
        await transport.validateConnection(true);
        const session = transport.session;
        if (
          session?.membership?.role !== response.role ||
          session?.membership?.deviceId !== r.profileId ||
          session.maxBytes !== config.maxBytes ||
          !session.boundReads ||
          !session.publicationIndex ||
          !session.attachmentFormats?.includes('text/html') ||
          !session.attachmentFormats.includes('image/png')
        )
          throw new GateError('invalid_receipt');
      } finally {
        transport.close();
        await link.close();
      }
      this.live(r);
      if (h.Zotero.Sync.Runner.syncInProgress) throw new GateError('sync_busy');
      const here = h.PathUtils.join(this.dir, 'binding.json');
      const tmp = h.PathUtils.join(folder, 'approved.json');
      await this.write(tmp, JSON.stringify(config));
      this.live(r);
      await h.IOUtils.move(tmp, here, { noOverwrite: true });
      await h.IOUtils.remove(this.path, { ignoreAbsent: true }).catch(() => {});
      this.row = undefined;
      this.grantedRole = response.role;
      return config;
    } finally {
      this.busy = false;
    }
  }
}

export async function storeReceipt(
  h: Host,
  c: Config,
  member: import('./transport.ts').Membership | undefined,
  write: boolean,
) {
  const file = h.PathUtils.join(privateDir(h), c.profileId, 'membership.paperbridge');
  const files = new Files(h, c.maxBytes);
  await files.noLinks(file, h.Zotero.Profile.dir);
  await files.noLinks(file + '.tmp', h.Zotero.Profile.dir);
  const record = {
    kind: 'paperbridge-role-receipt-v2',
    groupId: c.groupIds[0],
    userId: c.expectedUserId,
    role: member?.role ?? 'unconfirmed',
    write: !!member && write,
    deviceId: member?.deviceId,
    verifiedAt: Date.now(),
  };
  await h.IOUtils.writeUTF8(file, JSON.stringify(record, null, 2), {
    mode: 'overwrite',
    flush: true,
    tmpPath: file + '.tmp',
  });
  if (h.Services.appinfo.OS !== 'WINNT') await h.IOUtils.setPermissions(file, 0o600);
}
export async function exportServer(
  h: Host,
  win: any,
  c: Config,
  transport: Transport,
  active: () => boolean,
  packageOnly = false,
) {
  const data = checkServerProfile(await transport.manage({ action: 'profile' }));
  if (
    !active() ||
    data.groupId !== c.groupIds[0] ||
    data.storageNamespace !== c.storageNamespace ||
    data.hostKey !== c.relay?.hostKey
  )
    throw new GateError('bad_server');
  const { FilePicker } = h.ChromeUtils.importESModule('chrome://zotero/content/modules/filePicker.mjs');
  const picker = new FilePicker();
  if (packageOnly) {
    picker.init(win, '保存组内安装包，仅限本组分享', picker.modeSave);
    picker.defaultString = 'PaperBridge-Group-' + h.pluginVersion + '.xpi';
    picker.defaultExtension = 'xpi';
    picker.appendFilter('Zotero 插件', '*.xpi');
    const result = await picker.show();
    if (result === picker.returnReplace) throw new GateError('new_package');
    if (result !== picker.returnOK || !active()) return;
    await saveTeamPackage(h, picker.file, data, active);
    h.Services.prompt.alert(
      win,
      'PaperBridge',
      '只把这个 XPI 私发给组员。包内有本组的服务器地址和公钥，不含个人授权。组员安装后点「加入群组」即可申请。',
    );
    return;
  }
  picker.init(win, '保存可供本组共用的 PaperBridge 设置', picker.modeSave);
  picker.defaultString = 'PaperBridge-Server.paperbridge';
  picker.defaultExtension = 'paperbridge';
  picker.appendFilter('PaperBridge 通用服务器设置', '*.paperbridge');
  const result = await picker.show();
  if (result === picker.returnReplace) throw new GateError('new_filename');
  if (result !== picker.returnOK || !active()) return;
  if (!/\.paperbridge$/i.test(picker.file) || (await h.IOUtils.exists(picker.file)))
    throw new GateError('new_filename');
  await h.IOUtils.writeUTF8(picker.file, JSON.stringify(data, null, 2), { mode: 'create', flush: true });
  h.Services.prompt.alert(
    win,
    'PaperBridge',
    '通用设置已保存。包含群组编号、服务器地址和主机公钥。可在本组内分发，不含个人权限或密钥。',
  );
}
