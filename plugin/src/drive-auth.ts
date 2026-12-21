import { GateError } from '../../shared/model.ts';
import type { Config, Host } from './host.ts';

const GRAPH = 'https://graph.microsoft.com/v1.0';
const SCOPE = 'https://graph.microsoft.com/Files.ReadWrite offline_access';
const REALM = 'PaperBridge OneDrive v1';
const ORIGIN = 'chrome://paperbridge';
type Credentials = { account: string; refresh: string };
type Grant = { access: string; until: number };
export type DriveRequest = <T>(
  url: string, init: RequestInit, read: (response: Response) => Promise<T>,
) => Promise<T>;

export async function jsonBody(response: Response): Promise<any> {
  const reader = response.body?.getReader();
  if (!reader) throw new GateError('invalid_metadata');
  let total = 0, text = '';
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 131072) throw new GateError('invalid_metadata');
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch {
    throw new GateError('invalid_metadata');
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function graphError(response: Response, missing = 'not_published'): GateError {
  const retry = Number(response.headers.get('Retry-After')) * 1000;
  const code = ({
    401: 'needs_auth', 403: 'permission_denied', 404: missing, 409: 'content_conflict',
    412: 'content_conflict', 413: 'invalid_size', 429: 'service_busy', 507: 'drive_full',
  } as Record<number, string>)[response.status] || 'drive_unavailable';
  return new GateError(code, retry);
}

// Only this extension's exact realm and binding. No access to the desktop sync login.
export class DriveVault {
  private h: Host;
  private binding: string;
  constructor(h: Host, config: Config) {
    this.h = h;
    this.binding = [config.profileId, config.expectedUserId, config.storageNamespace,
      config.groupIds[0], config.oneDrive!.tenant, config.oneDrive!.clientId].join('/');
  }
  private login() {
    const rows = this.h.Services.logins.findLogins(ORIGIN, null, REALM)
      .filter((login: any) => login.username === this.binding);
    if (rows.length > 1) throw new GateError('drive_vault');
    return rows[0];
  }
  load(): Credentials | undefined {
    try {
      const login = this.login();
      if (!login) return;
      const c = JSON.parse(login.password);
      if (typeof c?.account !== 'string' || !c.account || typeof c.refresh !== 'string' || !c.refresh)
        throw new Error();
      return c;
    } catch { throw new GateError('drive_vault'); }
  }
  async save(value: Credentials) {
    try {
      const c = this.h.Components;
      const entry = c.classes['@mozilla.org/login-manager/loginInfo;1'].createInstance(c.interfaces.nsILoginInfo);
      entry.init(ORIGIN, null, REALM, this.binding, JSON.stringify(value), '', '');
      const previous = this.login();
      if (previous) this.h.Services.logins.modifyLogin(previous, entry);
      else await this.h.Services.logins.addLoginAsync(entry);
    } catch { throw new GateError('drive_vault'); }
  }
}

export class DriveAuth {
  private h: Host;
  private config: Config;
  private request: DriveRequest;
  private vault: DriveVault;
  private grant?: Grant;
  private pending?: Promise<Grant>;
  private stopped = false;
  private cancelWait?: () => void;
  constructor(h: Host, config: Config, request: DriveRequest) {
    this.h = h;
    this.config = config;
    this.request = request;
    this.vault = new DriveVault(h, config);
  }
  private check() {
    if (this.stopped) throw new GateError('plugin_stopped');
    if (this.config.expectedUserId !== String(this.h.Zotero.Users.getCurrentUserID() || ''))
      throw new GateError('account_changed');
  }
  private async post(type: 'token' | 'devicecode', fields: Record<string, string>) {
    this.check();
    const drive = this.config.oneDrive!;
    const body = Object.entries({ client_id: drive.clientId, ...fields })
      .map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
    const url = 'https://login.microsoftonline.com/' + drive.tenant + '/oauth2/v2.0/' + type;
    return this.request(url, {
      method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    }, async r => {
      if (r.status === 429 || r.status >= 500) throw graphError(r);
      const data = await jsonBody(r);
      if (!data || typeof data !== 'object' || (!r.ok && !data.error)) throw new GateError('needs_auth');
      return data;
    });
  }
  private async accept(reply: any, previous?: Credentials): Promise<Grant> {
    const access = reply.access_token, refresh = reply.refresh_token || previous?.refresh;
    if (reply.error || typeof access !== 'string' || !access || typeof refresh !== 'string' || !refresh ||
        !Number.isSafeInteger(reply.expires_in) || reply.expires_in <= 0 ||
        String(reply.token_type).toLowerCase() !== 'bearer') throw new GateError('needs_auth');
    this.check();
    // The member's own drive ID pins the Microsoft account across silent renewals.
    const drive = await this.request(GRAPH + '/me/drive?$select=id', {
      headers: { Authorization: 'Bearer ' + access },
    }, async r => {
      if (!r.ok) throw graphError(r, 'drive_missing');
      return jsonBody(r);
    });
    if (!drive?.id || typeof drive.id !== 'string' || drive.id.length > 256)
      throw new GateError('drive_missing');
    if (previous && previous.account !== drive.id) throw new GateError('account_changed');
    this.check();
    await this.vault.save({account:drive.id, refresh});
    this.check();
    this.grant = { access, until: Date.now() + Math.min(reply.expires_in, 86400) * 1000 };
    return this.grant;
  }
  private async refresh() {
    const c = this.vault.load();
    if (!c) throw new GateError('needs_auth');
    return this.accept(await this.post('token', {
      grant_type: 'refresh_token', refresh_token: c.refresh, scope: SCOPE,
    }), c);
  }
  async access() {
    this.check();
    if (this.grant && this.grant.until > Date.now() + 60000) return this.grant.access;
    if (!this.pending) this.pending = this.refresh().finally(() => { this.pending = undefined; });
    const grant = await this.pending;
    this.check();
    return grant.access;
  }
  invalidate(access: string) {
    if (this.grant?.access === access) this.grant = undefined;
  }
  private async device(show: (code: string) => void) {
    const previous = this.vault.load();
    const d = await this.post('devicecode', { scope: SCOPE });
    if (d.error || typeof d.user_code !== 'string' || !/^[A-Z0-9-]{5,24}$/i.test(d.user_code) ||
        typeof d.device_code !== 'string' || !d.device_code || !Number.isSafeInteger(d.expires_in))
      throw new GateError('drive_registration');
    const deadline = Date.now() + Math.min(d.expires_in, 1800) * 1000;
    let ms = 1000 * Math.max(5, Number.isSafeInteger(d.interval) ? d.interval : 5);
    this.check();
    show(d.user_code);
    while (Date.now() < deadline) {
      await new Promise<void>(resolve => {
        const id = this.h.setTimeout(resolve, ms);
        this.cancelWait = () => { this.h.clearTimeout(id); resolve(); };
      });
      this.cancelWait = undefined;
      if (Date.now() >= deadline) break;
      const reply = await this.post('token', {
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: d.device_code,
      });
      if (reply.error === 'authorization_pending') continue;
      if (reply.error === 'slow_down') { ms += 5000; continue; }
      if (reply.error === 'invalid_client' || reply.error === 'unauthorized_client')
        throw new GateError('drive_registration');
      return this.accept(reply, previous);
    }
    throw new GateError('needs_auth');
  }
  async login(show: (code: string) => void) {
    if (this.pending) throw new GateError('service_busy');
    this.pending = this.device(show).finally(() => { this.pending = undefined; });
    await this.pending;
  }
  close() {
    this.stopped = true;
    this.grant = undefined;
    this.cancelWait?.();
  }
}
