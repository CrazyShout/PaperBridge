import {
  GateError,
  ORIGIN,
  identityKey,
  sameContent,
  validateManifest,
  type Identity,
  type Manifest,
} from '../../shared/model.ts';
import type { Config, Host } from './host.ts';
import { validateConfig } from './state.ts';
import type { SessionInfo } from './transport.ts';
import { Files } from './files.ts';

// Shared file identity, local account checks and verified readback for direct providers.
export abstract class DirectStorage {
  private active = new Set<AbortController>();
  private closed = false;
  session?: SessionInfo;
  abstract readonly counters: { uploaded: number; downloaded: number; readbacks: number };
  abstract get folderName(): string;
  abstract validateConnection(force?: boolean): Promise<void>;
  abstract manifest(i: Identity): Promise<Manifest>;
  abstract publish(
    i: Identity,
    path: string,
    m: Manifest,
    operationId: string,
    beforeSend?: () => void,
  ): Promise<Manifest>;
  protected abstract receive(
    i: Identity,
    m: Manifest,
    target: string,
    progress?: (percent: number) => void,
  ): Promise<void>;
  constructor(
    protected h: Host,
    protected config: Config,
  ) {
    validateConfig(config, config.dataDir);
    if (!config.oneDrive && !config.webDAV) throw new GateError('invalid_config');
  }
  get connected() {
    return !!this.session;
  }
  protected live() {
    if (this.closed) throw new GateError('plugin_stopped');
    if (String(this.h.Zotero.Users.getCurrentUserID() || '') !== this.config.expectedUserId)
      throw new GateError('account_changed');
    if (this.h.Zotero.Prefs.get('sync.storage.groups.enabled') !== false)
      throw new GateError('isolation_broken');
    if (!this.h.Zotero.Groups.get(Number(this.config.groupIds[0]))) throw new GateError('group_removed');
  }
  protected async request<T>(url: string, init: RequestInit, read: (r: Response) => Promise<T>): Promise<T> {
    this.live();
    const AC = this.h.Zotero.getMainWindow().AbortController;
    const ctl = new AC();
    this.active.add(ctl);
    const timer = this.h.setTimeout(() => ctl.abort(), 90000);
    let response: Response | undefined;
    try {
      response = await fetch(url, {
        ...init,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: ctl.signal,
      });
      this.live();
      const result = await read(response);
      this.live();
      return result;
    } catch (e) {
      if (e instanceof GateError) throw e;
      throw new GateError(this.closed ? 'plugin_stopped' : 'drive_unavailable');
    } finally {
      if (response && !response.bodyUsed) await response.body?.cancel().catch(() => {});
      this.h.clearTimeout(timer);
      this.active.delete(ctl);
    }
  }
  protected expected(i: Identity): Manifest {
    identityKey(i);
    const p = (this.config.webDAV ?? this.config.oneDrive)!.papers[i.attachmentKey];
    if (!p || i.storageNamespace !== this.config.storageNamespace || i.groupId !== this.config.groupIds[0])
      throw new GateError('permission_denied');
    return validateManifest(
      {
        storageNamespace: i.storageNamespace,
        groupId: i.groupId,
        attachmentKey: i.attachmentKey,
        parentItemKey: p.parentItemKey,
        sizeBytes: p.sizeBytes,
        sha256: p.sha256,
        schemaVersion: 1,
        zoteroAPIOrigin: ORIGIN,
        libraryType: 'group',
        contentRevision: 1,
        manifestRevision: 1,
        status: 'ready',
        mimeType: 'application/pdf',
      },
      i,
      this.config.maxBytes,
    );
  }
  protected leaf(i: Identity) {
    return i.groupId + '-' + i.attachmentKey + '.pdf';
  }
  async metadata(i: Identity) {
    this.live();
    const expected = this.expected(i);
    const z = this.h.Zotero;
    const lib = z.Groups.getLibraryIDFromGroupID(Number(i.groupId));
    const item = await z.Items.getByLibraryAndKeyAsync(lib, i.attachmentKey);
    if (
      !lib ||
      !item ||
      item.libraryID !== lib ||
      item.key !== i.attachmentKey ||
      item.deleted ||
      !item.isPDFAttachment() ||
      !item.isStoredFileAttachment()
    )
      throw new GateError('attachment_unavailable');
    if (!item.synced || !item.version) throw new GateError('waiting_metadata');
    if ((item.parentItem?.key || null) !== expected.parentItemKey) throw new GateError('parent_changed');
    return {
      key: item.key,
      version: item.version,
      parentItemKey: expected.parentItemKey,
      hasOfficialFile: !!(item.attachmentSyncedHash || item.attachmentSyncedModificationTime),
    };
  }
  async download(i: Identity, m: Manifest, destination: string, progress?: (percent: number) => void) {
    await this.receive(i, m, destination, progress);
    this.counters.downloaded++;
  }
  async verifyRemote(i: Identity, m: Manifest) {
    const { PathUtils: p, Services: s, IOUtils: io } = this.h;
    const files = new Files(this.h, this.config.maxBytes);
    const dir = p.join(this.config.dataDir, 'group-cloud-sync');
    const temp = p.join(dir, 'readback-' + s.uuid.generateUUID().toString().slice(1, -1) + '.part');
    await files.noLinks(temp, this.config.dataDir);
    await files.space(dir, m.sizeBytes);
    if (await io.exists(temp)) throw new GateError('path_changed');
    try {
      await this.receive(i, m, temp);
      if (!sameContent(await files.digest(temp), m)) throw new GateError('content_conflict');
      this.counters.readbacks++;
    } finally {
      await io.remove(temp, { ignoreAbsent: true });
    }
  }
  abortActive() {
    for (const abort of this.active) abort.abort();
  }
  close() {
    this.closed = true;
    this.abortActive();
    this.session = undefined;
  }
}
