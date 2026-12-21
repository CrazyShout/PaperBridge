import { GateError, identityKey, sameContent, type Identity, type Manifest } from '../../shared/model.ts';
import type { Config, Host } from './host.ts';
import { receivePDF } from './transport.ts';
import { DriveAuth, graphError, jsonBody } from './drive-auth.ts';
import { DirectStorage } from './direct-storage.ts';

const GRAPH = 'https://graph.microsoft.com/v1.0';
const PART = 10 * 320 * 1024;
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9!._-]{1,256}$/.test(v) && v !== '.' && v !== '..';
type Folder = { drive: string; item: string };
type Binding = Folder & { namespace: string; groupId: string; profileId: string; userId: string; client: string };
const folderPath = (f: Folder) => '/drives/' + encodeURIComponent(f.drive) + '/items/' + encodeURIComponent(f.item);

function microsoftUrl(raw: unknown, sharing = false) {
  try {
    if (typeof raw !== 'string' || !raw || raw.length > 16384) throw Error();
    const url = new URL(raw);
    const roots = sharing ? ['1drv.ms','onedrive.live.com','sharepoint.com'] :
      ['sharepoint.com','1drv.com','onedrive.com','onedrive.live.com','1drv.ms','sharepointonline.com'];
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
        !roots.some(root => url.hostname === root || url.hostname.endsWith('.' + root))) throw Error();
    return url.href;
  } catch { throw new GateError('drive_url'); }
}

// Direct provider for a single private shared folder and an explicitly pinned set of PDFs.
// Zotero metadata stays in Zotero. Only PDF bytes and opaque attachment names go to Graph.
export class OneDrive extends DirectStorage {
  private auth: DriveAuth;
  private bindingFile: string;
  private folder?: Folder;
  private cached?: { key: string; url: string; expires: number };
  private releaseUrl?: ReturnType<typeof setTimeout>;
  readonly counters = { graph: 0, uploadParts: 0, uploaded: 0, downloaded: 0, readbacks: 0 };

  constructor(h: Host, config: Config) {
    super(h,config);
    if (!config.oneDrive) throw new GateError('invalid_config');
    this.auth = new DriveAuth(h, config, this.request.bind(this));
    this.bindingFile = h.PathUtils.join(config.dataDir, 'group-cloud-sync', 'onedrive-folder.json');
  }
  get folderName() {
    return 'PaperBridge-' + this.config.storageNamespace;
  }
  private async graph(path: string, init: RequestInit = {}, missing = 'drive_missing', before?: () => void) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const access = await this.auth.access();
      before?.();
      this.counters.graph++;
      try {
        return await this.request(GRAPH + path, {
          ...init, headers: { ...init.headers, Authorization: 'Bearer ' + access },
        }, async r => {
          if (!r.ok) throw graphError(r, missing);
          return jsonBody(r);
        });
      } catch (e) {
        if (e instanceof GateError && ['permission_denied', 'drive_missing'].includes(e.code)) {
          this.session = undefined;
          this.clearDownload();
        }
        if (!(e instanceof GateError) || e.code !== 'needs_auth') throw e;
        this.auth.invalidate(access);
        this.session = undefined;
      }
    }
    throw new GateError('needs_auth');
  }
  async login(show: (userCode: string) => void) {
    this.live();
    if (!this.config.oneDrive!.clientId) throw new GateError('drive_registration');
    await this.auth.login(show);
    this.session = undefined;
    this.clearDownload();
  }
  private binding(f: Folder): Binding {
    const c = this.config;
    return { drive: f.drive, item: f.item, namespace: c.storageNamespace, groupId: c.groupIds[0],
      profileId: c.profileId, userId: c.expectedUserId, client: c.oneDrive!.clientId };
  }
  private async stored(): Promise<Folder | undefined> {
    const io = this.h.IOUtils;
    if (!(await io.exists(this.bindingFile))) return;
    const data = await io.readJSON(this.bindingFile).catch(() => null);
    if (!data || !id(data.item) || !id(data.drive) ||
        Object.entries(this.binding(data)).some(([key, value]) => data[key] !== value))
      throw new GateError('invalid_state');
    return { drive: data.drive, item: data.item };
  }
  private folderFrom(raw: any): Folder {
    const f = raw?.remoteItem ?? raw;
    if (!f?.folder || f.deleted || f.name !== this.folderName || !id(f.id) || !id(f.parentReference?.driveId))
      throw new GateError('drive_folder');
    return { drive: f.parentReference.driveId, item: f.id };
  }
  // Bind once. Invitations are resolved only by Graph and never persisted as URLs.
  async bind(link?: string) {
    this.live();
    if (!this.config.oneDrive!.clientId) throw new GateError('drive_registration');
    if (await this.stored()) throw new GateError('drive_bound');
    let entry;
    if (link !== undefined) {
      const shared = microsoftUrl(link.trim(), true);
      const encoded = this.h.Zotero.getMainWindow().btoa(shared)
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      entry = await this.graph('/shares/u!' + encoded + '/driveItem', { headers: { Prefer: 'redeemSharingLink' } });
    } else {
      const path = '/me/drive/root:/' + encodeURIComponent(this.folderName);
      try {
        entry = await this.graph(path, {}, 'not_published');
      } catch (e) {
        if (!(e instanceof GateError) || e.code !== 'not_published') throw e;
        entry = await this.graph('/me/drive/root/children', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({name:this.folderName, folder:{}, '@microsoft.graph.conflictBehavior':'fail'}),
        });
      }
    }
    const f = this.folderFrom(entry);
    await this.confirm(f);
    const io = this.h.IOUtils;
    await io.writeUTF8(this.bindingFile, JSON.stringify(this.binding(f)), {
      mode: 'create', noOverwrite: true,
    });
    this.folder = f;
    this.session = { groups: [], maxBytes: this.config.maxBytes };
  }
  private async confirm(f: Folder) {
    const actual = this.folderFrom(await this.graph(folderPath(f) + '?$select=id,name,folder,parentReference,deleted'));
    if (actual.item !== f.item || actual.drive !== f.drive) throw new GateError('drive_folder');
  }
  async validateConnection(force = false) {
    this.live();
    if (!this.config.oneDrive!.clientId) throw new GateError('drive_unbound');
    if (!force && this.folder && this.session) return;
    const folder = await this.stored();
    if (!folder) throw new GateError('drive_unbound');
    this.session = undefined;
    await this.confirm(folder);
    this.folder = folder;
    this.session = { groups: [], maxBytes: this.config.maxBytes };
  }
  private async lookup(i: Identity) {
    const expected = this.expected(i);
    await this.validateConnection();
    const name = this.leaf(i);
    const obj = await this.graph(folderPath(this.folder!) + ':/' + name +
      '?$select=id,name,size,file,parentReference,@microsoft.graph.downloadUrl', {}, 'not_published');
    if (!obj?.file || obj.remoteItem || obj.name !== name || obj.parentReference?.id !== this.folder!.item ||
        obj.parentReference?.driveId !== this.folder!.drive || obj.size !== expected.sizeBytes)
      throw new GateError('content_conflict');
    return microsoftUrl(obj['@microsoft.graph.downloadUrl']);
  }
  async manifest(i: Identity) {
    const m = this.expected(i);
    const url = await this.lookup(i);
    this.clearDownload();
    this.cached = { key: identityKey(i), url, expires: Date.now() + 15000 };
    this.releaseUrl = this.h.setTimeout(() => this.clearDownload(), 15000);
    return m;
  }
  protected async receive(i: Identity, m: Manifest, target: string, progress?: (percent: number) => void) {
    if (!sameContent(this.expected(i), m)) throw new GateError('content_conflict');
    await this.validateConnection();
    const cached = this.cached;
    this.clearDownload();
    const url = cached?.key === identityKey(i) && cached.expires > Date.now() ? cached.url : await this.lookup(i);
    await this.request(url, {}, async r => {
      if (r.status === 401 || r.status === 403) throw new GateError('drive_unavailable');
      if (r.status !== 200) throw graphError(r, 'object_missing');
      await receivePDF(this.h, r, m, target, this.config.maxBytes, progress);
    });
  }
  async publish(i: Identity, path: string, m: Manifest, _operationId: string, beforeSend?: () => void) {
    const expected = this.expected(i);
    if (!sameContent(expected, m) || m.parentItemKey !== expected.parentItemKey)
      throw new GateError('content_conflict');
    await this.validateConnection();
    const name = this.leaf(i);
    const result = await this.graph(folderPath(this.folder!) + ':/' + name + ':/createUploadSession', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({item:{name,'@microsoft.graph.conflictBehavior':'fail'}}),
    }, 'drive_missing', beforeSend);
    const upload = microsoftUrl(result?.uploadUrl);
    for (let start = 0; start < m.sizeBytes; start += PART) {
      const end = Math.min(start + PART, m.sizeBytes);
      const chunk = await this.h.IOUtils.read(path, {offset:start, maxBytes:end-start});
      if (chunk.byteLength !== end - start) throw new GateError('source_changing');
      beforeSend?.();
      const complete = end === m.sizeBytes;
      await this.request(upload, {
        method:'PUT', body:chunk, headers:{
          'Content-Range': 'bytes ' + start + '-' + (end - 1) + '/' + m.sizeBytes,
        },
      }, async r => {
        if (!r.ok) throw graphError(r, 'drive_unavailable');
        const item = await jsonBody(r);
        if (complete) {
          if (![200,201].includes(r.status) || item.name !== name || item.size !== m.sizeBytes || !item.file)
            throw new GateError('invalid_metadata');
        } else if (r.status !== 202 || item.nextExpectedRanges?.[0]?.split('-')[0] !== String(end)) {
          throw new GateError('drive_unavailable');
        }
      });
      this.counters.uploadParts++;
    }
    beforeSend?.();
    this.clearDownload();
    await this.verifyRemote(i, m);
    beforeSend?.();
    this.counters.uploaded++;
    return expected;
  }
  private clearDownload() {
    this.cached = undefined;
    if (this.releaseUrl) this.h.clearTimeout(this.releaseUrl);
    this.releaseUrl = undefined;
  }
  override abortActive() {
    this.clearDownload();
    super.abortActive();
  }
  override close() {
    this.auth.close();
    super.close();
  }
}
