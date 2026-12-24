import {
  GateError,
  identityKey,
  validateManifest,
  supportedType,
  type Identity,
  type Manifest,
} from '../../shared/model.ts';
import { parsePolicy, type UploadPolicy } from './policy.ts';
import type { Config, Host } from './host.ts';

export type PublicationPage = { cursor: string; more: boolean; entries: Manifest[] };
export type Membership = {
  role: 'reader' | 'member' | 'admin' | 'owner';
  groupId: string;
  deviceId: string;
  pending?: number;
  notice?: number;
  policy?: UploadPolicy;
};
export type PackUpload = { source: string; path: string; manifest: Manifest; version: number; operationId: string };
export type SessionInfo = {
  deviceStats?: boolean;
  smallPacks?: boolean;
  membership?: Membership;
  publicationIndex?: boolean;
  attachmentFormats?: string[];
  boundReads?: boolean;
  expiresAt?: number;
  previousTokenSha256?: string;
  maxBytes?: number;
  groups: { groupId: string; write: boolean }[];
};
const serviceErrors = new Set([
  'invalid_pack', 'pack_split',
  'verification_mismatch', 'verification_locked', 'already_reviewed', 'application_limit', 'membership_disabled',
  'pdf_over_limit', 'policy_changed', 'policy_size', 'invalid_policy',
  'authorization_backoff',
  'service_busy',
  'staging_full',
  'staging_corrupt',
  'object_missing',
  'object_corrupt',
  'attachment_unavailable',
  'legacy_requires_consensus',
  'operation_conflict',
  'content_conflict',
  'invalid_metadata',
  'authorization_unavailable',
  'cloud_unavailable',
]);

export class Transport {
  private active = new Set<AbortController>();
  private closed = false;
  private connection?: Promise<void>;
  private verifiedUntil = 0;
  onMembership?: (m: Membership | undefined, canWrite: boolean) => void;
  session?: SessionInfo;
  lastServerTiming?: string;
  lastCache?: 'hit' | 'miss' | 'bypass' | 'shared';
  constructor(
    private h: Host,
    private config: Config,
    private beforeRequest?: () => Promise<void>,
  ) {
    if (
      config.oneDrive !== undefined ||
      config.webDAV !== undefined ||
      typeof config.endpoint !== 'string' ||
      !/^http:\/\/127\.0\.0\.1(?::[1-9][0-9]{0,4})?\/?$/.test(config.endpoint)
    )
      throw new GateError('p1_requires_loopback');
    let url: URL;
    try {
      url = new URL(config.endpoint);
    } catch {
      throw new GateError('p1_requires_loopback');
    }
    if (
      url.protocol !== 'http:' ||
      url.hostname !== '127.0.0.1' ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    )
      throw new GateError('p1_requires_loopback');
    if (typeof config.sessionToken !== 'string' || !/^[a-f0-9]{64}$/.test(config.sessionToken))
      throw new GateError('needs_auth');
  }
  private base(i: Identity) {
    identityKey(i);
    if (this.config.storageNamespace !== i.storageNamespace || !this.config.groupIds.includes(i.groupId))
      throw new GateError('permission_denied');
    return `${this.config.endpoint!.replace(/\/$/, '')}/v1/groups/${i.groupId}/items/${i.attachmentKey}`;
  }
  private async request<T>(
    url: string,
    options: RequestInit,
    consume: (response: Response) => Promise<T>,
    beforeSend?: () => void,
  ): Promise<T> {
    if (this.closed) throw new GateError('plugin_stopped');
    if (
      this.config.relay &&
      String(this.h.Zotero.Users.getCurrentUserID() || '') !== this.config.expectedUserId
    )
      throw new GateError('account_changed');
    if (this.beforeRequest) {
      await this.beforeRequest();
      if (this.closed) throw new GateError('plugin_stopped');
      if (String(this.h.Zotero.Users.getCurrentUserID() || '') !== this.config.expectedUserId)
        throw new GateError('account_changed');
    }
    beforeSend?.();
    const AC = this.h.Zotero.getMainWindow().AbortController;
    const abort = new AC();
    this.active.add(abort);
    const transfer = options.method === 'PUT' || url.endsWith('/content');
    const timer = this.h.setTimeout(
      () => abort.abort(),
      transfer && this.config.maxBytes >= 104857600 ? 600000 : 60000,
    );
    try {
      let response: Response;
      try {
        response = await fetch(url, {
          ...options,
          credentials: 'omit',
          redirect: 'error',
          cache: 'no-store',
          headers: { ...options.headers, Authorization: `Bearer ${this.config.sessionToken}` },
          signal: abort.signal,
        });
      } catch {
        throw new GateError(this.closed ? 'plugin_stopped' : 'transport_failed');
      }
      if (!response.ok) {
        this.verifiedUntil = 0;
        if (response.status === 401 || response.status === 403) {
          this.session = undefined;
          this.onMembership?.(undefined, false);
        }
        const retry = Number(response.headers.get('Retry-After')) * 1000;
        let code =
          (
            {
              401: 'needs_auth',
              403: 'permission_denied',
              404: 'not_published',
              409: 'content_conflict',
              413: 'invalid_size',
              429: 'authorization_backoff',
              507: 'staging_full',
            } as Record<number, string>
          )[response.status] || 'transport_failed';
        if (![401, 404].includes(response.status) || url.endsWith('/v1/manage')) {
          try {
            const detail = await this.json(response);
            if (serviceErrors.has(detail?.error)) code = detail.error;
          } catch {
            /* Untrusted response text never reaches the UI or task file. */
          }
        } else await response.body?.cancel().catch(() => {});
        throw new GateError(code, Number.isSafeInteger(retry + Date.now()) ? retry : undefined);
      }
      return await consume(response);
    } catch (error) {
      this.verifiedUntil = 0;
      if (error instanceof GateError) throw error;
      throw new GateError(this.closed ? 'plugin_stopped' : 'transport_failed');
    } finally {
      this.active.delete(abort);
      this.h.clearTimeout(timer);
    }
  }
  abortActive() {
    for (const abort of this.active) abort.abort();
  }
  close() {
    this.closed = true;
    this.abortActive();
  }
  async validateConnection(force = false): Promise<void> {
    if (this.closed) throw new GateError('plugin_stopped');
    if (!this.config.expectedUserId) throw new GateError('account_changed');
    if (!force && Date.now() < this.verifiedUntil) return;
    if (!this.connection) {
      this.connection = this.request(
        this.config.endpoint!.replace(/\/$/, '') + '/v1/session',
        {},
        async (response) => {
          const s = await this.json(response);
          if (s?.schemaVersion !== 1 || s.userId !== this.config.expectedUserId)
            throw new GateError('account_changed');
          if (
            s.storageNamespace !== this.config.storageNamespace ||
            (s.maxBytes !== undefined &&
              (!Number.isSafeInteger(s.maxBytes) || s.maxBytes < 8 || s.maxBytes > 512 * 1024 * 1024)) ||
            (s.previousTokenSha256 !== undefined &&
              (typeof s.previousTokenSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(s.previousTokenSha256))) ||
            !Array.isArray(s.groups) ||
            s.groups.length > 100 ||
            s.groups.some(
              (g: any) =>
                typeof g?.groupId !== 'string' ||
                !/^[1-9][0-9]{0,14}$/.test(g.groupId) ||
                typeof g.write !== 'boolean',
            ) ||
            new Set(s.groups.map((g: any) => g.groupId)).size !== s.groups.length ||
            this.config.groupIds.some((id) => !s.groups.some((g: any) => g.groupId === id))
          )
            throw new GateError('permission_denied');
          if (s.expiresAt !== undefined && (!Number.isSafeInteger(s.expiresAt) || s.expiresAt <= Date.now()))
            throw new GateError('needs_auth');
          const member = s.membership;
          if (
            member !== undefined &&
            (!member ||
              !['reader', 'member', 'admin', 'owner'].includes(member.role) ||
              s.groups.length !== 1 ||
              member.groupId !== s.groups[0].groupId ||
              typeof member.deviceId !== 'string' ||
              !/^[a-f0-9-]{36}$/.test(member.deviceId) ||
              (this.config.inviteId && this.config.inviteId !== member.deviceId) ||
              (member.role === 'reader' && s.groups[0].write) ||
              [member.notice, member.pending].some(
                (n) => n !== undefined && (!Number.isSafeInteger(n) || n < 0),
              ))
          )
            throw new GateError('invalid_metadata');
          if (member?.policy !== undefined) member.policy=parsePolicy(member.policy,s.maxBytes ?? this.config.maxBytes);
          this.session = {
            ...(member ? { membership: member } : {}),
            ...(member && s.deviceStats === 1 ? { deviceStats: true } : {}),
            ...(member && s.smallPacks === 1 ? { smallPacks: true } : {}),
            publicationIndex: s.publicationIndex === 1,
            attachmentFormats: Array.isArray(s.attachmentFormats)
              ? s.attachmentFormats.filter(supportedType)
              : ['application/pdf'],
            boundReads: s.boundReads === 1,
            expiresAt: s.expiresAt,
            previousTokenSha256: s.previousTokenSha256,
            maxBytes: s.maxBytes,
            groups: s.groups.map((g: any) => ({ groupId: g.groupId, write: g.write })),
          };
          if (
            this.config.daily &&
            !this.closed &&
            String(this.h.Zotero.Users.getCurrentUserID() || '') === this.config.expectedUserId
          )
            this.onMembership?.(this.session.membership, this.session.groups[0].write);
          this.verifiedUntil = Math.min(Date.now() + 60000, s.expiresAt ?? Infinity);
        },
      ).finally(() => {
        this.connection = undefined;
      });
    }
    return this.connection;
  }
  async manage(body: Record<string, string | number | boolean>) {
    await this.validateConnection();
    const role = this.session?.membership?.role;
    if (!this.config.daily || (role !== 'owner' && role !== 'admin'))
      throw new GateError('permission_denied');
    return this.request(
      this.config.endpoint!.replace(/\/$/, '') + '/v1/manage',
      { method: 'POST', headers: body.action === 'list'
          ? { 'Content-Type': 'application/json', 'X-PaperBridge-Stats': '1' }
          : { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      (response) => this.json(response, 524288),
    );
  }
  private async json(response: Response, limit = 16384) {
    const reader = response.body?.getReader();
    if (!reader) throw new GateError('invalid_manifest');
    const decoder = new TextDecoder();
    let total = 0,
      text = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > limit) throw new GateError('invalid_manifest');
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      try {
        return JSON.parse(text);
      } catch {
        throw new GateError('invalid_manifest');
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  async changes(groupId: string, since: string): Promise<PublicationPage | undefined> {
    const cursor = /^[a-f0-9]{24}\.(?:0|[1-9][0-9]{0,15})$/;
    if (
      !this.config.groupIds.includes(groupId) ||
      !/^[1-9][0-9]{0,14}$/.test(groupId) ||
      (since !== '0' && !cursor.test(since))
    )
      throw new GateError('invalid_identity');
    await this.validateConnection();
    if (!this.session?.publicationIndex) return;
    const url =
      this.config.endpoint!.replace(/\/$/, '') + '/v1/groups/' + groupId + '/changes?since=' + since;
    return this.request(
      url,
      this.config.daily ? { headers: { 'X-PaperBridge-Formats': '2' } } : {},
      async (response) => {
        const page = await this.json(response);
        const ns = this.config.storageNamespace;
        if (
          page?.schemaVersion !== 1 ||
          page.groupId !== groupId ||
          page.storageNamespace !== ns ||
          typeof page.cursor !== 'string' ||
          !cursor.test(page.cursor) ||
          !Number.isSafeInteger(Number(page.cursor.split('.')[1])) ||
          typeof page.more !== 'boolean' ||
          !Array.isArray(page.entries) ||
          page.entries.length > 24
        )
          throw new GateError('invalid_manifest');
        const [tag, pos] = page.cursor.split('.');
        const last = since.startsWith(tag + '.') ? Number(since.split('.')[1]) : 0;
        if (Number(pos) < last || ((page.more || page.entries.length) && Number(pos) === last))
          throw new GateError('invalid_manifest');
        const seen = new Set<string>();
        const entries = page.entries.map((m: Manifest) => {
          if (!m || seen.has(m.attachmentKey)) throw new GateError('invalid_manifest');
          const checked = validateManifest(
            m,
            { storageNamespace: ns, groupId, attachmentKey: m.attachmentKey },
            this.config.maxBytes,
          );
          seen.add(checked.attachmentKey);
          return checked;
        });
        return { cursor: page.cursor, more: page.more, entries };
      },
    );
  }
  async manifest(i: Identity): Promise<Manifest> {
    await this.validateConnection();
    return this.request(this.base(i), {}, async (r) =>
      validateManifest(await this.json(r), i, this.config.maxBytes),
    );
  }
  async metadata(
    i: Identity,
  ): Promise<{
    key: string;
    version: number;
    parentItemKey: string | null;
    hasOfficialFile: boolean;
    mimeType?: string;
  }> {
    await this.validateConnection();
    return this.request(this.base(i) + '/metadata', {}, async (response) => {
      const value = await this.json(response);
      if (
        value.key !== i.attachmentKey ||
        !Number.isSafeInteger(value.version) ||
        value.version < 1 ||
        typeof value.hasOfficialFile !== 'boolean' ||
        (value.mimeType !== undefined && !supportedType(value.mimeType)) ||
        (value.parentItemKey !== null &&
          (typeof value.parentItemKey !== 'string' || !/^[A-Z0-9]{8}$/.test(value.parentItemKey)))
      )
        throw new GateError('invalid_metadata');
      return value;
    });
  }
  async publishPack(entries: PackUpload[], generation: string, before: () => void): Promise<Manifest[]> {
    await this.validateConnection();
    const member = this.session?.membership;
    if (!this.config.daily || !this.session?.smallPacks || !member || !member.policy ||
        member.role === 'reader' || !this.session.groups[0]?.write ||
        generation !== member.policy.generation || member.policy.mode === 'manual')
      throw new GateError('policy_changed');
    if (entries.length < 2 || entries.length > 8) throw new GateError('invalid_size');
    const win = this.h.Zotero.getMainWindow();
    const parts: BlobPart[] = ['PBPACK1\n'];
    const index = [];
    let total = 8;
    for (const { manifest: m, path, operationId, version } of entries) {
      this.base(m);
      validateManifest(m, m, this.config.maxBytes);
      if (m.groupId !== member.groupId || (member.policy.mode === 'pdf' && m.mimeType !== 'application/pdf'))
        throw new GateError('policy_changed');
      if (m.sizeBytes > member.policy.maxBytes || m.sizeBytes > 1048576 ||
          (total += m.sizeBytes) > Math.min(this.config.maxBytes, 2097160)) throw new GateError('invalid_size');
      const f = await win.File.createFromFileName(path);
      if (f.size !== m.sizeBytes) throw new GateError('source_changing');
      parts.push(f);
      index.push([m.attachmentKey, m.parentItemKey, m.mimeType, m.sizeBytes, m.sha256, operationId, version]);
    }
    const type = 'application/x-paperbridge-pack';
    const body = new win.Blob(parts, { type });
    if (body.size !== total) throw new GateError('invalid_size');
    const url = this.config.endpoint!.replace(/\/$/, '') + '/v1/groups/' + member.groupId + '/packs';
    before();
    return this.request(url, {
      method: 'PUT', body,
      headers: { 'Content-Type': type, 'X-PaperBridge-Auto': generation, 'X-PaperBridge-Pack': JSON.stringify(index) },
    }, async (res) => {
      const rows = (await this.json(res))?.entries;
      if (!Array.isArray(rows) || rows.length !== entries.length) throw new GateError('invalid_manifest');
      return rows.map((value, idx) => {
        const m = entries[idx].manifest;
        const checked = validateManifest(value, m, this.config.maxBytes);
        if (checked.sha256 !== m.sha256 || checked.sizeBytes !== m.sizeBytes ||
            checked.parentItemKey !== m.parentItemKey || checked.mimeType !== m.mimeType)
          throw new GateError('content_conflict');
        return checked;
      });
    }, before);
  }

  async publish(
    i: Identity,
    path: string,
    m: Manifest,
    operationId: string,
    beforeSend?: () => void,
    autoGeneration?: string,
  ): Promise<Manifest> {
    await this.validateConnection();
    if (this.session?.groups.find((g) => g.groupId === i.groupId)?.write === false)
      throw new GateError('permission_denied');
    if (this.session?.maxBytes && m.sizeBytes > this.session.maxBytes)
      throw new GateError(this.session.maxBytes === 104857600 ? 'pdf_over_limit' : 'invalid_size');
    const policy=this.session?.membership?.policy;
    if(autoGeneration!==undefined && (!policy || policy.generation!==autoGeneration || policy.mode==='manual' ||
      (policy.mode==='pdf' && m.mimeType!=='application/pdf')))throw new GateError('policy_changed');
    if(policy && m.sizeBytes>policy.maxBytes)throw new GateError('policy_size');
    const FileCtor = this.h.Zotero.getMainWindow().File;
    const file = await FileCtor.createFromFileName(path);
    beforeSend?.();
    return this.request(
      this.base(i),
      {
        method: 'PUT',
        body: file,
        headers: {
          'Content-Type': m.mimeType,
          'X-Content-SHA256': m.sha256,
          'X-Operation-ID': operationId,
          ...(autoGeneration ? { 'X-PaperBridge-Auto':autoGeneration } : {}),
          'X-Parent-Key': m.parentItemKey || '',
        },
      },
      async (r) => validateManifest(await this.json(r), i, this.config.maxBytes),
    );
  }
  async download(i: Identity, m: Manifest, destination: string, progress?: (percent: number) => void) {
    // After a successful handshake the content request itself verifies the
    // account and namespace. A downgraded server cannot supply unbound bytes.
    if (!this.session?.boundReads || (this.session.expiresAt ?? Infinity) <= Date.now())
      await this.validateConnection();
    const binding = this.session?.boundReads ? this.config.expectedUserId + '/' + i.storageNamespace : '';
    const headers: Record<string, string> = { 'X-PaperBridge-SHA256': m.sha256 };
    if (binding) headers['X-PaperBridge-Reader'] = binding;
    validateManifest(m, i, this.config.maxBytes);
    this.lastServerTiming = undefined;
    this.lastCache = undefined;
    return this.request(this.base(i) + '/content', { headers }, async (r) => {
      if (binding && r.headers.get('X-PaperBridge-Reader') !== binding) {
        this.session = undefined;
        await r.body?.cancel().catch(() => {});
        throw new GateError('account_changed');
      }
      const cache = r.headers.get('X-PaperBridge-Cache');
      if (cache === 'hit' || cache === 'miss' || cache === 'bypass' || cache === 'shared')
        this.lastCache = cache;
      const timing = r.headers.get('Server-Timing');
      if (timing && /^admit;dur=\d{1,8}, storage;dur=\d{1,8}, recheck;dur=\d{1,8}$/.test(timing))
        this.lastServerTiming = timing;
      await receivePDF(this.h, r, m, destination, this.config.maxBytes, progress);
    });
  }
}

export async function receivePDF(
  h: Host,
  r: Response,
  m: Manifest,
  destination: string,
  maximum: number,
  progress?: (percent: number) => void,
  allowChunked = false,
) {
  if (!Number.isSafeInteger(m.sizeBytes) || m.sizeBytes < 8 || m.sizeBytes > maximum)
    throw new GateError('invalid_size');
  const length = r.headers.get('Content-Length');
  if (!r.body || ((length !== null || !allowChunked) && length !== String(m.sizeBytes))) {
    await r.body?.cancel().catch(() => {});
    throw new GateError('invalid_size');
  }
  const reader = r.body.getReader();
  let written = 0,
    last = -1;
  try {
    await h.IOUtils.write(destination, new Uint8Array(), { mode: 'create' });
    // Coalesce small network chunks to reduce native file opens and IPC.
    const block = new Uint8Array(Math.min(256 * 1024, m.sizeBytes));
    let used = 0;
    const flush = async () => {
      if (!used) return;
      await h.IOUtils.write(destination, block.subarray(0, used), { mode: 'append' });
      written += used;
      used = 0;
      const percent = Math.floor((written / m.sizeBytes) * 100);
      if (percent >= last + 5 || percent === 100) {
        last = percent;
        progress?.(percent);
      }
    };
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const total = written + used + value.length;
      if (total > m.sizeBytes || total > maximum) throw new GateError('invalid_size');
      for (let offset = 0; offset < value.length; ) {
        const count = Math.min(block.length - used, value.length - offset);
        block.set(value.subarray(offset, offset + count), used);
        used += count;
        offset += count;
        if (used === block.length) await flush();
      }
    }
    await flush();
    if (written !== m.sizeBytes) throw new GateError('incomplete_download');
  } finally {
    await reader.cancel().catch(() => {});
  }
}
