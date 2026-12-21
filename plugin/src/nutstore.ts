import { GateError, sameContent, type Identity, type Manifest } from '../../shared/model.ts';
import { DirectStorage } from './direct-storage.ts';
import { tokenDigest } from './state.ts';
import { Files } from './files.ts';
import type { Config, Host } from './host.ts';
import { receivePDF } from './transport.ts';

const BASE = 'https://dav.jianguoyun.com/dav/';
const ORIGIN = 'chrome://paperbridge';
const REALM = 'PaperBridge Nutstore WebDAV v1';
type Account = { user: string; secret: string };
type Strategy = 'put' | 'move' | 'unique';

async function small(r: Response, limit = 4096) {
  const reader = r.body?.getReader();
  if (!reader) throw new GateError('dav_protocol');
  const decoder = new TextDecoder();
  let text = '',
    length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) throw new GateError('dav_protocol');
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function account(user: string, secret: string): Account {
  if (
    typeof user !== 'string' ||
    !/^[a-zA-Z0-9.!#$%&'*+_=?^{}|~-]{1,128}@[a-zA-Z0-9.-]{1,160}$/.test(user) ||
    typeof secret !== 'string' ||
    !/^[\x21-\x7e]{6,200}$/.test(secret)
  )
    throw new GateError('needs_auth');
  return { user, secret };
}

export class Nutstore extends DirectStorage {
  readonly counters = { requests: 0, uploaded: 0, downloaded: 0, readbacks: 0 };
  private binding: string;
  private mode?: Strategy;
  private retryAt = 0;
  private verifiedWrite?: Strategy;
  private resolved = new Map<string, string>();
  readonly probes: string[] = [];
  accountTag = '';
  lastStatus = 0;
  lastMethod = '';
  constructor(h: Host, c: Config) {
    super(h, c);
    if (!c.webDAV) throw new GateError('invalid_config');
    this.binding = [c.profileId, c.expectedUserId, c.storageNamespace, c.groupIds[0], this.folderName].join(
      '/',
    );
  }
  get folderName() {
    return this.config.webDAV!.folder;
  }
  get strategy() {
    return this.mode;
  }
  private url(name: string) {
    if (!/^[a-zA-Z0-9_.-]{1,180}$/.test(name) || name === '.' || name === '..')
      throw new GateError('invalid_identity');
    return BASE + encodeURIComponent(this.folderName) + '/' + name;
  }
  private entry() {
    const rows = this.h.Services.logins
      .findLogins(ORIGIN, null, REALM)
      .filter((l: any) => l.username === this.binding);
    if (rows.length > 1) throw new GateError('drive_vault');
    return rows[0];
  }
  private credentials(): Account {
    this.live();
    try {
      const entry = this.entry();
      if (!entry) throw new GateError('drive_unbound');
      const data = JSON.parse(entry.password);
      return account(data.user, data.secret);
    } catch (e) {
      if (e instanceof GateError) throw e;
      throw new GateError('drive_vault');
    }
  }
  private async save(pair: Account) {
    this.live();
    try {
      const c = this.h.Components;
      const login = c.classes['@mozilla.org/login-manager/loginInfo;1'].createInstance(
        c.interfaces.nsILoginInfo,
      );
      login.init(ORIGIN, null, REALM, this.binding, JSON.stringify(pair), '', '');
      const old = this.entry();
      if (old) this.h.Services.logins.modifyLogin(old, login);
      else await this.h.Services.logins.addLoginAsync(login);
    } catch {
      throw new GateError('drive_vault');
    }
  }
  private async call<T>(
    pair: Account,
    method: 'HEAD' | 'GET' | 'PUT' | 'MOVE' | 'DELETE' | 'PROPFIND',
    name: string,
    headers: Record<string, string>,
    body: BodyInit | undefined,
    read: (r: Response) => Promise<T>,
  ) {
    this.live();
    if (Date.now() < this.retryAt) throw new GateError('service_busy', this.retryAt - Date.now());
    const url = name ? this.url(name) : BASE + encodeURIComponent(this.folderName) + '/';
    const encoded = this.h.Zotero.getMainWindow().btoa(pair.user + ':' + pair.secret);
    this.lastMethod = method;
    this.lastStatus = 0;
    this.counters.requests++;
    return this.request(
      url,
      { method, body, headers: { ...headers, Authorization: 'Basic ' + encoded } },
      async (r) => {
        this.lastStatus = r.status;
        if (this.probes.length < 24) this.probes.push(method + '-' + r.status);
        if (r.status === 401 || r.status === 403) {
          this.session = undefined;
          throw new GateError(r.status === 401 ? 'needs_auth' : 'permission_denied');
        }
        if (r.status === 429 || r.status === 503) {
          const seconds = Number(r.headers.get('Retry-After'));
          const delay =
            1000 * Math.min(3600, Math.max(30, Number.isFinite(seconds) && seconds > 0 ? seconds : 60));
          this.retryAt = Date.now() + delay;
          throw new GateError('service_busy', delay);
        }
        if (r.status === 507) throw new GateError('drive_full');
        if (r.status === 413) throw new GateError('invalid_size');
        if (r.status >= 500 || r.status === 408 || r.status === 423) throw new GateError('drive_unavailable');
        if (r.status >= 300 && r.status < 400) throw new GateError('drive_url');
        return read(r);
      },
    );
  }
  private get marker() {
    return 'PaperBridge-' + this.config.storageNamespace + '.txt';
  }
  private markerText(mode: Strategy) {
    return ['PaperBridge v1', this.config.storageNamespace, this.config.groupIds[0], mode].join('\n') + '\n';
  }
  private async text(pair: Account, name: string) {
    return this.call(pair, 'GET', name, {}, undefined, async (r) => {
      if (r.status === 404) return undefined;
      if (r.status !== 200) throw new GateError('dav_protocol');
      return small(r);
    });
  }
  private async check(pair: Account) {
    const text = await this.text(pair, this.marker);
    const mode = (['put', 'move', 'unique'] as const).find((x) => this.markerText(x) === text);
    if (!mode || (this.mode && this.mode !== mode)) throw new GateError('drive_folder');
    return mode;
  }
  private randomLeaf() {
    const uuid = this.h.Services.uuid.generateUUID().toString().slice(1, -1);
    if (!/^[a-f0-9-]{36}$/i.test(uuid)) throw new GateError('invalid_identity');
    return 'PB-' + uuid + '.tmp';
  }
  private async put(pair: Account, name: string, body: BodyInit, pdf = false) {
    return this.call(
      pair,
      'PUT',
      name,
      { 'Content-Type': pdf ? 'application/pdf' : 'text/plain', 'If-None-Match': '*' },
      body,
      async (r) => r.status,
    );
  }
  private async move(pair: Account, from: string, to: string) {
    return this.call(
      pair,
      'MOVE',
      from,
      { Destination: this.url(to), Overwrite: 'F' },
      undefined,
      async (r) => r.status,
    );
  }
  private async clearTemp(pair: Account, name: string) {
    if (!/^PB-[a-f0-9-]{36}\.tmp$/i.test(name)) throw new GateError('invalid_identity');
    await this.call(pair, 'DELETE', name, {}, undefined, async (r) => {
      if (![200, 204, 404].includes(r.status)) throw new GateError('dav_protocol');
    });
  }
  // Only random, tiny files created by this attempt participate in destructive overwrite probes.
  private async probe(pair: Account): Promise<Strategy> {
    const a = this.randomLeaf(),
      b = this.randomLeaf();
    const owned = new Set<string>();
    try {
      if ((await this.put(pair, a, 'first')) !== 201) throw new GateError('dav_unsafe');
      owned.add(a);
      const second = await this.put(pair, a, 'second');
      if (second === 412 && (await this.text(pair, a)) === 'first') return 'put';
      if ((await this.put(pair, b, 'other')) !== 201) throw new GateError('dav_unsafe');
      owned.add(b);
      const result = await this.move(pair, a, b);
      if (result === 412 && (await this.text(pair, b)) === 'other') return 'move';
      // Some implementations ignore both conditional writes. Do not reuse a
      // destination on these servers, even for concurrent identical uploads.
      return 'unique';
    } finally {
      for (const name of owned) await this.clearTemp(pair, name).catch(() => {});
    }
  }
  private async create(
    pair: Account,
    name: string,
    body: BodyInit,
    pdf: boolean,
    mode: Strategy,
    guard?: () => void,
  ) {
    const temporary = mode === 'move' ? this.randomLeaf() : undefined;
    guard?.();
    const status = await this.put(pair, temporary ?? name, body, pdf);
    if (status === 412) throw new GateError('content_conflict');
    if (status !== 201) throw new GateError('dav_unsafe');
    if (!temporary) return;
    let moved = false;
    try {
      guard?.();
      const code = await this.move(pair, temporary, name);
      if (code === 412) throw new GateError('content_conflict');
      if (code !== 201) throw new GateError('dav_unsafe');
      moved = true;
    } finally {
      if (!moved) await this.clearTemp(pair, temporary).catch(() => {});
    }
  }
  private ready(mode: Strategy, user: string) {
    this.live();
    this.accountTag = tokenDigest(this.h, this.config.storageNamespace + '/' + user.toLowerCase()).slice(
      0,
      12,
    );
    this.mode = mode;
    this.session = { groups: [], maxBytes: this.config.maxBytes };
  }
  async connect(user: string, password: string) {
    this.live();
    const pair = account(user, password);
    const prior = this.entry();
    if (prior && this.credentials().user.toLowerCase() !== user.toLowerCase())
      throw new GateError('account_changed');
    this.session = undefined;
    const marker = await this.text(pair, this.marker);
    if (marker === undefined && !prior && this.config.webDAV!.owner) {
      await this.call(
        pair,
        'PROPFIND',
        '',
        { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
        '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/></D:prop></D:propfind>',
        async (r) => {
          if (r.status === 404) throw new GateError('drive_missing');
          if (r.status !== 207 || !/<(?:[\w.-]+:)?collection[\s/>]/i.test(await small(r, 16384)))
            throw new GateError('dav_protocol');
        },
      );
      const mode = await this.probe(pair);
      this.verifiedWrite = mode;
      await this.create(pair, this.marker, this.markerText(mode), false, mode);
    }
    // Check independent of any stale password. A missing marker can only be
    // initialized by the designated owner of a fresh namespace.
    const mode = await this.check(pair);
    await this.save(pair);
    this.ready(mode, pair.user);
  }
  async validateConnection(force = false) {
    this.live();
    if (this.connected && !force) return;
    this.session = undefined;
    const pair = this.credentials();
    const mode = await this.check(pair);
    this.ready(mode, pair.user);
  }
  private prefix(i: Identity) {
    return (
      'PB-' +
      this.config.storageNamespace.slice(4) +
      '-' +
      i.attachmentKey +
      '-' +
      this.expected(i).sha256 +
      '-'
    );
  }
  private async findUnique(i: Identity) {
    const prefix = this.prefix(i);
    // Use one level only. Accept only an exact filename we can reconstruct on the
    // preconfigured host. Never dereference hrefs or follow a server-provided URL.
    const listing = await this.call(
      this.credentials(),
      'PROPFIND',
      '',
      { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
      '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/></D:prop></D:propfind>',
      async (r) => {
        if (r.status !== 207) throw new GateError('dav_protocol');
        return small(r, 2097152);
      },
    );
    const root = '/dav/' + this.folderName + '/';
    if (!/<(?:[\w.-]+:)?multistatus[\s>]/i.test(listing) || !/<\/(?:[\w.-]+:)?multistatus\s*>/i.test(listing))
      throw new GateError('dav_protocol');
    const hrefs = Array.from(listing.matchAll(/<(?:[\w.-]+:)?href\b[^>]*>([^<]*)<\/(?:[\w.-]+:)?href\s*>/gi));
    if (!hrefs.length || hrefs.length >= 750) throw new GateError('dav_listing');
    const names: string[] = [];
    let seen = false;
    for (const [, value] of hrefs) {
      const raw = value.trim();
      let path;
      try {
        const u = new URL(raw, BASE);
        if (u.origin !== 'https://dav.jianguoyun.com' || u.search || u.hash || u.username || u.password)
          continue;
        path = decodeURIComponent(u.pathname);
      } catch {
        continue;
      }
      if (path === root || path === root.slice(0, -1)) seen = true;
      if (!path.startsWith(root)) continue;
      const name = path.slice(root.length);
      if (name.startsWith(prefix) && /^[a-f0-9-]{36}\.pdf$/i.test(name.slice(prefix.length)))
        names.push(name);
    }
    if (!seen) throw new GateError('dav_protocol');
    if (!names.length) throw new GateError('not_published');
    return names.sort()[0];
  }
  private remoteName(i: Identity) {
    if (this.mode !== 'unique') return this.leaf(i);
    const name = this.resolved.get(i.attachmentKey);
    if (!name || !name.startsWith(this.prefix(i))) throw new GateError('invalid_metadata');
    return name;
  }
  async manifest(i: Identity) {
    const expected = this.expected(i);
    await this.validateConnection();
    if (this.mode === 'unique') {
      this.resolved.delete(i.attachmentKey);
      this.resolved.set(i.attachmentKey, await this.findUnique(i));
      return expected;
    }
    await this.call(this.credentials(), 'HEAD', this.leaf(i), {}, undefined, async (r) => {
      if (r.status === 404) throw new GateError('not_published');
      if (r.status !== 200) throw new GateError('dav_protocol');
      const n = r.headers.get('Content-Length');
      if (n !== null && n !== String(expected.sizeBytes)) throw new GateError('content_conflict');
    });
    return expected;
  }
  protected async receive(i: Identity, m: Manifest, target: string, progress?: (p: number) => void) {
    if (!sameContent(this.expected(i), m)) throw new GateError('content_conflict');
    await this.validateConnection();
    await this.call(this.credentials(), 'GET', this.remoteName(i), {}, undefined, async (r) => {
      if (r.status === 404) throw new GateError('object_missing');
      if (r.status !== 200) throw new GateError('dav_protocol');
      await receivePDF(this.h, r, m, target, this.config.maxBytes, progress, true);
    });
  }
  async publish(i: Identity, path: string, m: Manifest, op: string, guard?: () => void) {
    const expected = this.expected(i);
    if (!sameContent(expected, m) || expected.parentItemKey !== m.parentItemKey)
      throw new GateError('content_conflict');
    const files = new Files(this.h, this.config.maxBytes);
    const dir = this.h.PathUtils.join(this.config.dataDir, 'group-cloud-sync', 'staging');
    if (!/^[a-f0-9-]{36}$/i.test(op) || path !== this.h.PathUtils.join(dir, op + '.pdf'))
      throw new GateError('path_escape');
    await files.noLinks(path, this.config.dataDir);
    if (!sameContent(await files.digest(path), expected)) throw new GateError('source_changing');
    const data = await this.h.Zotero.getMainWindow().File.createFromFileName(path);
    await this.validateConnection(true);
    const pair = this.credentials();
    const mode = this.mode!;
    if (mode !== 'unique' && this.verifiedWrite !== mode) {
      if ((await this.probe(pair)) !== mode) throw new GateError('dav_unsafe');
      this.verifiedWrite = mode;
    }
    const leaf = mode === 'unique' ? this.prefix(i) + this.randomLeaf().slice(3, -4) + '.pdf' : this.leaf(i);
    await this.create(pair, leaf, data, true, mode, guard);
    if (mode === 'unique') this.resolved.set(i.attachmentKey, leaf);
    guard?.();
    await this.verifyRemote(i, expected);
    guard?.();
    this.counters.uploaded++;
    return expected;
  }
}
