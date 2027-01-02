import {
  GateError,
  identityKey,
  validateManifest,
  supportedType,
  type Identity,
  type Manifest,
} from '../../shared/model.ts';
import { checkKeys, parseGaps, type GapPurpose } from './gaps.ts';
import { updateHeader } from './update-health.ts';
import { parseClientPolicy, stableVersion, updateNotice, versionHeader, type UpdateNotice } from './client-version.ts';
import { parsePolicy, type UploadPolicy } from './policy.ts';
import type { Config, Host } from './host.ts';
import { PairLink, receivePair, type ExtraLink } from './paired.ts';

export type PublicationPage = { cursor: string; more: boolean; entries: Manifest[] };
export type Membership = {
  role: 'reader' | 'member' | 'admin' | 'owner';
  groupId: string;
  deviceId: string;
  adminEligible?: boolean;
  pending?: number;
  notice?: number;
  policy?: UploadPolicy;
};
export type PackUpload = { source: string; path: string; manifest: Manifest; version: number; operationId: string };
export type SessionInfo = {
  gapCheck?: boolean;
  activityFeed?: boolean;
  deviceStats?: boolean;
  smallPacks?: boolean;
  membership?: Membership;
  publicationIndex?: boolean;
  attachmentFormats?: string[];
  boundReads?: boolean;
  sealedReads?: boolean;
  gzipReads?: boolean;
  pairedReads?: boolean;
  expiresAt?: number;
  previousTokenSha256?: string;
  maxBytes?: number;
  groups: { groupId: string; write: boolean }[];
};
const serviceErrors = new Set([
  'role_changed','invalid_role','role_not_connected',
  'admin_code_expired','admin_code_mismatch',
  'invalid_reminder', 'reminder_unavailable', 'reminder_cooldown',
  'invalid_client_policy', 'client_policy_changed', 'client_policy_limit',
  'invalid_pack', 'pack_split', 'repair_changed', 'invalid_batch',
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
  private pair?: PairLink;
  private third?: PairLink;
  private boostUntil = 0;
  private abortGeneration = 0;
  private active = new Set<AbortController>();
  private closed = false;
  private connection?: Promise<void>;
  private verifiedUntil = 0;
  private policyGeneration = 0;
  private retryVersionAt = 0;
  onUpdateNotice?: (notice: UpdateNotice | undefined) => void;
  update?: UpdateNotice;
  get requiresUpdate() { return this.update?.kind === 'required'; }
  get versionRetryMs() { return Math.max(0,this.retryVersionAt - Date.now()); }
  private recordUpdate(notice?: UpdateNotice) {
    if (this.closed) return;
    if (notice && this.update?.kind===notice.kind && this.update.minimum===notice.minimum &&
        this.update.deadline===notice.deadline) notice=this.update;
    this.update = notice;
    if (this.requiresUpdate) {
      this.verifiedUntil = 0;
      this.session = undefined;
      this.policyGeneration++;
      this.retryVersionAt = Date.now() + 300000;
      this.pair?.abort();
      this.third?.abort();
    } else this.retryVersionAt = 0;
    this.onUpdateNotice?.(notice);
  }
  onMembership?: (m: Membership | undefined, canWrite: boolean) => void;
  session?: SessionInfo;
  lastServerTiming?: string;
  lastCache?: 'hit' | 'miss' | 'bypass' | 'shared';
  constructor(
    private h: Host,
    private config: Config,
    private beforeRequest?: () => Promise<void>,
    createExtra?: (c: Config) => ExtraLink,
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
    if (createExtra && beforeRequest && config.daily && config.relay && h.Services?.appinfo?.OS === 'WINNT') {
      this.pair = new PairLink(h, config, createExtra);
      this.third = new PairLink(h, config, createExtra, 2);
    }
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
    const generation = this.abortGeneration;
    const handshake = url.endsWith('/v1/session');
    if (this.requiresUpdate && !handshake) throw new GateError('update_required',this.versionRetryMs);
    if (
      this.config.relay &&
      String(this.h.Zotero.Users.getCurrentUserID() || '') !== this.config.expectedUserId
    )
      throw new GateError('account_changed');
    if (this.beforeRequest) {
      await this.beforeRequest();
      if (this.closed) throw new GateError('plugin_stopped');
      if (generation !== this.abortGeneration) throw new GateError('transport_failed');
      if (String(this.h.Zotero.Users.getCurrentUserID() || '') !== this.config.expectedUserId)
        throw new GateError('account_changed');
    }
    if (this.requiresUpdate && !handshake) throw new GateError('update_required',this.versionRetryMs);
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
          headers: { ...options.headers, ...versionHeader(this.h.pluginVersion),
            ...(handshake && this.config.daily ? updateHeader(this.h) : {}), Authorization: `Bearer ${this.config.sessionToken}` },
          signal: abort.signal,
        });
      } catch {
        throw new GateError(this.closed ? 'plugin_stopped' : 'transport_failed');
      }
      if (!response.ok) {
        this.verifiedUntil = 0;
        if (response.status === 426) {
          const raw = response.headers.get('X-PaperBridge-Minimum');
          await response.body?.cancel().catch(() => {});
          if (!this.closed && generation === this.abortGeneration)
            this.recordUpdate({kind:'required', minimum:stableVersion(raw) ? raw : ''});
          const e = new GateError('update_required',300000);
          if (stableVersion(raw)) e.minimum = raw;
          throw e;
        }
        if (response.status === 401 || response.status === 403) {
          this.session = undefined;
          this.recordUpdate();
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
    this.abortGeneration++;
    this.pair?.abort();
    this.boostUntil = 0;
    this.third?.abort();
    for (const abort of this.active) abort.abort();
  }
  close() {
    this.closed = true;
    this.pair?.close();
    this.third?.close();
    this.abortActive();
  }
  async validateConnection(force = false): Promise<void> {
    if (this.closed) throw new GateError('plugin_stopped');
    if (!this.config.expectedUserId) throw new GateError('account_changed');
    if (!force && this.requiresUpdate && this.versionRetryMs)
      throw new GateError('update_required',this.versionRetryMs);
    if (!force && Date.now() < this.verifiedUntil) return;
    if (!this.connection) {
      const epoch = this.policyGeneration;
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
              (member.adminEligible !== undefined && (member.adminEligible !== true || member.role !== 'member')) ||
              [member.notice, member.pending].some(
                (n) => n !== undefined && (!Number.isSafeInteger(n) || n < 0),
              ))
          )
            throw new GateError('invalid_metadata');
          if (member?.policy !== undefined) member.policy=parsePolicy(member.policy,s.maxBytes ?? this.config.maxBytes);
          if (epoch !== this.policyGeneration) throw new GateError('update_required',this.versionRetryMs);
          const policy = member && s.clientPolicy !== undefined ? parseClientPolicy(s.clientPolicy) : undefined;
          const notice = policy && updateNotice(policy,this.h.pluginVersion);
          if (notice?.kind === 'required') {
            this.recordUpdate(notice);
            throw Object.assign(new GateError('update_required',300000),{minimum:notice.minimum});
          }
          this.session = {
            ...(member ? { membership: member } : {}),
            ...(member && s.deviceStats === 1 ? { deviceStats: true } : {}),
            ...(member && s.gapCheck === 1 ? {gapCheck:true} : {}),
            ...(member && s.activityFeed === 1 ? { activityFeed:true } : {}),
            ...(member && s.smallPacks === 1 ? { smallPacks: true } : {}),
            publicationIndex: s.publicationIndex === 1,
            attachmentFormats: Array.isArray(s.attachmentFormats)
              ? s.attachmentFormats.filter(supportedType)
              : ['application/pdf'],
            boundReads: s.boundReads === 1,
            ...(s.gzipReads === 1 && s.boundReads === 1 ? { gzipReads: true } : {}),
            ...(s.pairedReads === 1 && s.boundReads === 1 && s.gzipReads === 1 && s.sealedReads === 1 &&
              member ? { pairedReads: true } : {}),
            ...(s.sealedReads === 1 && s.boundReads === 1 ? { sealedReads: true } : {}),
            expiresAt: s.expiresAt,
            previousTokenSha256: s.previousTokenSha256,
            maxBytes: s.maxBytes,
            groups: s.groups.map((g: any) => ({ groupId: g.groupId, write: g.write })),
          };
          this.recordUpdate(notice);
          if (
            this.config.daily &&
            !this.closed &&
            String(this.h.Zotero.Users.getCurrentUserID() || '') === this.config.expectedUserId
          )
            this.onMembership?.(this.session.membership, this.session.groups[0].write);
          const until = notice?.deadline && policy ? Date.now() + (notice.deadline-policy.now) : Infinity;
          this.verifiedUntil = Math.min(Date.now() + 60000, s.expiresAt ?? Infinity, until);
        },
      ).finally(() => {
        this.connection = undefined;
      });
    }
    return this.connection;
  }
  async adminCode() {
    await this.validateConnection(true);
    const member = this.session?.membership;
    if (!this.config.daily || !member?.adminEligible || member.role !== 'member' ||
        !this.session?.groups[0]?.write || member.deviceId !== this.config.profileId)
      throw new GateError('permission_denied');
    const proof = await this.request(
      this.config.endpoint!.replace(/\/$/, '') + '/v1/manage',
      {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({action:'admin-code'})},
      response=>this.json(response,512),
    );
    if (this.closed || this.session?.membership !== member ||
        String(this.h.Zotero.Users.getCurrentUserID() || '') !== this.config.expectedUserId)
      throw new GateError('account_changed');
    if (typeof proof?.code !== 'string' || !/^[A-F0-9]{10}$/.test(proof.code) ||
        !Number.isSafeInteger(proof.until) || proof.until<=Date.now() || proof.until>Date.now()+360000)
      throw new GateError('invalid_metadata');
    return proof.code as string;
  }
  async manage(body: Record<string, string | number | boolean>) {
    await this.validateConnection();
    const role = this.session?.membership?.role;
    if (!this.config.daily || (role !== 'owner' && role !== 'admin'))
      throw new GateError('permission_denied');
    if (body.action==='admin-code' || (['confirm-admin','set-role'].includes(String(body.action)) && role!=='owner'))
      throw new GateError('permission_denied');
    return this.request(
      this.config.endpoint!.replace(/\/$/, '') + '/v1/manage',
      { method: 'POST', headers: body.action === 'list'
          ? { 'Content-Type': 'application/json', 'X-PaperBridge-Stats': '1', 'X-PaperBridge-Papers': '1' }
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
  async uploads(groupId: string, before = 0) {
    await this.validateConnection();
    if (!this.config.daily || !this.session?.activityFeed || this.session.membership?.groupId !== groupId ||
        !this.config.groupIds.includes(groupId) || !/^[1-9][0-9]{0,14}$/.test(groupId) ||
        !Number.isSafeInteger(before) || before < 0) throw new GateError('permission_denied');
    const url = this.config.endpoint!.replace(/\/$/, '') + '/v1/groups/' + groupId + '/uploads?before=' + before;
    return this.request(url, {}, async response => {
      const page = await this.json(response);
      if (page?.groupId !== groupId || !Array.isArray(page.uploads) || page.uploads.length > 24 ||
          (page.next !== null && (!Number.isSafeInteger(page.next) || page.next <= 0 || (before && page.next >= before))))
        throw new GateError('invalid_metadata');
      const seen = new Set<string>();
      const uploads = page.uploads.map((r:any) => {
        if (!r || typeof r.userId !== 'string' || !/^[1-9][0-9]{0,14}$/.test(r.userId) ||
            typeof r.attachmentKey !== 'string' || !/^[A-Z0-9]{8}$/.test(r.attachmentKey) ||
            seen.has(r.attachmentKey) || !supportedType(r.mimeType) ||
            !Number.isSafeInteger(r.sizeBytes) || r.sizeBytes < 8 ||
            (r.at !== null && (!Number.isSafeInteger(r.at) || r.at < 1 || r.at > 8640000000000000)))
          throw new GateError('invalid_metadata');
        seen.add(r.attachmentKey);
        return {userId:String(r.userId),attachmentKey:String(r.attachmentKey),at:r.at as number|null,
          mimeType:String(r.mimeType),sizeBytes:Number(r.sizeBytes)};
      });
      return {uploads, next:page.next as number|null};
    });
  }
  async gaps(groupId:string,keys:string[],purpose:GapPurpose) {
    checkKeys(keys);
    if (!this.config.daily || !this.config.groupIds.includes(groupId) || !['admin','repair'].includes(purpose))
      throw new GateError('permission_denied');
    await this.validateConnection();
    const session=this.session, member=session?.membership;
    if (!session?.gapCheck) throw new GateError('gap_unsupported');
    if (!member || member.groupId!==groupId || !session.groups.find(g=>g.groupId===groupId)?.write ||
        member.role==='reader' || (purpose==='admin' && !['admin','owner'].includes(member.role)))
      throw new GateError('permission_denied');
    const url=this.config.endpoint!.replace(/\/$/,'')+'/v1/groups/'+groupId+'/gaps';
    return this.request(url,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({purpose,keys})},async res=>parseGaps(await this.json(res,32768),groupId,keys,purpose));
  }
  async changes(groupId: string, since: string, coverage?: string): Promise<PublicationPage | undefined> {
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
      this.config.daily ? { headers: { 'X-PaperBridge-Formats': '2',
        ...(this.session.activityFeed && this.session.membership?.groupId === groupId &&
          coverage && /^(0|[1-9]\d{0,6})\/(0|[1-9]\d{0,6})\/(0|[1-9]\d{0,6})$/.test(coverage)
          ? {'X-PaperBridge-Coverage':coverage} : {}) } } : {},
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
    repairVersion?: number,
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
    if (repairVersion!==undefined && (!this.session?.gapCheck || !autoGeneration ||
        !Number.isSafeInteger(repairVersion) || repairVersion<1)) throw new GateError('repair_changed');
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
          ...(repairVersion!==undefined ? {'X-PaperBridge-Repair':String(repairVersion)} : {}),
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
    const window = binding && this.session?.sealedReads && m.mimeType === 'application/pdf' &&
      m.sizeBytes >= 131072 && m.sizeBytes <= 16 * 1024 * 1024 ? this.h.Zotero.getMainWindow() : undefined;
    if (window?.crypto?.subtle) headers['X-PaperBridge-Sealed'] = '1';
    // Avoid the CPU tradeoff on fast local links. Request only a supported
    // transfer variant. Older servers and other attachment formats are unchanged.
    if (this.session?.gzipReads && this.h.Services?.appinfo?.OS === 'WINNT' &&
        headers['X-PaperBridge-Sealed'] && typeof window?.DecompressionStream === 'function')
      headers['X-PaperBridge-Gzip'] = '1';
    this.lastServerTiming = undefined;
    this.lastCache = undefined;
    const generation = this.abortGeneration;
    const auxiliary = this.session?.pairedReads && headers['X-PaperBridge-Gzip'] ? this.pair : undefined;
    // Never wait for SSH to start the main request. The relay can select
    // the side only if it has already authenticated the matching offer.
    const attempt = auxiliary?.begin(m.sizeBytes);
    if (attempt) headers['X-PaperBridge-Pair'] = attempt.id;
    const canBoost = auxiliary && this.third && this.active.size === 0 && m.sizeBytes >= 1048576;
    if (canBoost) headers['X-PaperBridge-Boost'] = '1';
    const extra = canBoost && attempt && auxiliary.readyForBoost && Date.now() < this.boostUntil
      ? this.third?.begin(m.sizeBytes, this.boostUntil) : undefined;
    if (extra) headers['X-PaperBridge-Third'] = extra.id;
    let discarded = false;
    let released = false;
    const releaseExtra = () => {
      if (!released) {
        extra?.discard?.();
        void extra?.ready.then(p=>p?.cancel());
      }
      released = true;
    };
    const discard = () => {
      releaseExtra();
      if (!discarded) void attempt?.ready.then(p => p?.cancel());
      discarded = true;
    };
    return this.request(this.base(i) + '/content', { headers }, async (r) => {
      const started = Date.now();
      if (binding && r.headers.get('X-PaperBridge-Reader') !== binding) {
        this.session = undefined;
        await r.body?.cancel().catch(() => {});
        throw new GateError('account_changed');
      }
      const cache = r.headers.get('X-PaperBridge-Cache');
      if (cache === 'hit' || cache === 'miss' || cache === 'bypass' || cache === 'shared')
        this.lastCache = cache;
      const gzip = r.headers.get('X-PaperBridge-Gzip');
      const paired = r.headers.get('X-PaperBridge-Pair');
      const third = r.headers.get('X-PaperBridge-Third');
      if (third !== null && (!extra || paired === null || third !== extra.id)) {
        await r.body?.cancel().catch(()=>{});
        throw new GateError('invalid_metadata');
      }
      if (third === null) releaseExtra();
      if (paired !== null && (!attempt || paired !== attempt.id || gzip !== '1' ||
          r.headers.get('X-PaperBridge-Sealed') !== '1')) {
        await r.body?.cancel().catch(() => {});
        throw new GateError('invalid_metadata');
      }
      if (paired === null) discard();
      const boost = canBoost && r.headers.get('X-PaperBridge-Boost') === '1';
      if (canBoost && generation === this.abortGeneration) this.boostUntil = boost ? started + 10000 : 0;
      let queuedBoost = false;
      // Use the payload bytes from all active lanes. Progress percentages
      // can include decompression, the trailer and a local file write.
      let nextSample = 256 * 1024;
      const observe = !third && auxiliary && m.sizeBytes >= 1048576
        ? (bytes: number, elapsed: number) => {
          if (generation !== this.abortGeneration || bytes < nextSample || elapsed <= 0) return;
          nextSample = bytes + 128 * 1024;
          if (!paired) auxiliary.sample(bytes, elapsed);
          if (!boost || Date.now() >= this.boostUntil || this.active.size > 1) return;
          // A slow miss can be limited by the provider. Don't warm a
          // third SSH forward for a trickle from the cloud.
          if ((cache === 'miss' || cache === 'bypass') && bytes * 1000 < elapsed * 768 * 1024) return;
          if (auxiliary.readyForBoost) this.third?.sample(bytes, elapsed);
          else if (!queuedBoost && auxiliary.opening && elapsed >= 210 && bytes * 1000 <= elapsed * 2.5 * 1048576) {
            queuedBoost = true;
            const lease = this.boostUntil;
            void auxiliary.opening.then(() => {
              if (generation === this.abortGeneration && auxiliary.readyForBoost &&
                  this.boostUntil >= lease && Date.now() < lease && this.active.size <= 1)
                this.third?.sample(bytes, elapsed);
            });
          }
        } : undefined;
      if (gzip !== null && (gzip !== '1' || !headers['X-PaperBridge-Gzip'] ||
          (r.headers.has('X-PaperBridge-Sealed') ? r.headers.has('Content-Encoding') :
            r.headers.get('Content-Encoding') !== 'gzip' || cache !== 'hit'))) {
        await r.body?.cancel().catch(() => {});
        throw new GateError('invalid_metadata');
      }
      if (r.headers.has('X-PaperBridge-Sealed')) {
        if (!headers['X-PaperBridge-Sealed'] || r.headers.get('X-PaperBridge-Sealed') !== '1') {
          await r.body?.cancel().catch(() => {});
          throw new GateError('invalid_metadata');
        }
        const side = paired ? await attempt?.ready : undefined;
        const more = third ? await extra?.ready : undefined;
        if (generation !== this.abortGeneration || (paired && !side) || (third && !more)) {
          await r.body?.cancel().catch(() => {});
          throw new GateError('transport_failed');
        }
        this.lastServerTiming = await receiveSealed(this.h, window, r, m, destination, progress, gzip === '1',
          side?.response, more?.response, observe);
        return;
      }
      const timing = r.headers.get('Server-Timing');
      if (timing && /^admit;dur=\d{1,8}, storage;dur=\d{1,8}, recheck;dur=\d{1,8}$/.test(timing))
        this.lastServerTiming = timing;
      await receivePDF(this.h, r, m, destination, this.config.maxBytes, progress, gzip === '1', observe);
    }).finally(discard);
  }
}

// Only negotiated, size-capped PDFs enter this path. WebCrypto must verify
// the entire message before creating a plaintext file. The existing install
// path then independently checks the header, SHA-256, identity and path.
async function receiveSealed(
  h: Host, win: Window & typeof globalThis, r: Response, m: Manifest, destination: string,
  progress?: (percent: number) => void, gzip = false, side?: Response, third?: Response,
  observe?: (bytes: number, elapsed: number) => void,
) {
  const size = m.sizeBytes;
  const length = size + 72 + (gzip ? 65536 : 0);
  if (!r.body || (gzip ? r.headers.has('Content-Length') : r.headers.get('Content-Length') !== String(length))) {
    await r.body?.cancel().catch(() => {});
    throw new GateError('invalid_size');
  }
  const reader = side ? undefined : r.body.getReader();
  const wire = new win.Uint8Array(length);
  const start = Date.now();
  let count = 0, last = -1;
  try {
    if (side) {
      count = await receivePair(r,side,wire,n => {
        observe?.(n, Date.now() - start);
        const pct = Math.min(90, Math.floor(100 * n / length));
        if (pct >= last + 5) { last = pct; progress?.(pct); }
      },third);
    } else for (;;) {
      const { value, done } = await reader!.read();
      if (done) break;
      if (count + value.length > length) throw new GateError('invalid_size');
      wire.set(value, count);
      count += value.length;
      observe?.(count - 72, Date.now() - start);
      const pct = Math.min(gzip ? 90 : 99, Math.floor(100 * count / length));
      if (pct >= last + 5) {
        last = pct;
        progress?.(pct);
      }
    }
    if (count <= 72 || (!gzip && count !== length)) throw new GateError('incomplete_download');
    const end = count - 72;
    const times = new win.DataView(wire.buffer, end + 28, 12);
    const timing = 'admit;dur=' + times.getUint32(0) + ', storage;dur=' + times.getUint32(4) +
      ', recheck;dur=' + times.getUint32(8);
    const iv = wire.slice(end, end + 12);
    // WebCrypto expects the 16-byte authentication tag directly after the body.
    wire.copyWithin(end, end + 12, end + 28);
    const aad = new win.Uint8Array(32);
    for (let i = 0; i < 32; i++) aad[i] = parseInt(m.sha256.slice(i * 2, i * 2 + 2), 16);
    let plain: ArrayBuffer;
    try {
      const subtle = win.crypto.subtle;
      const key = await subtle.importKey('raw', wire.subarray(end + 40, count), 'AES-GCM', false, ['decrypt']);
      plain = await subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, wire.subarray(0, end + 16));
    } catch {
      throw new GateError('object_corrupt');
    }
    if (gzip) {
      // Only authenticated bytes reach the inflater. The receiver limits
      // uncompressed output to the exact manifest length while streaming.
      const body = new win.Blob([plain]).stream().pipeThrough(new win.DecompressionStream('gzip'));
      await receivePDF(h, new win.Response(body), m, destination, size,
        pct => progress?.(last + Math.floor((100 - last) * pct / 100)), true);
      return timing;
    }
    if (plain.byteLength !== size) throw new GateError('invalid_size');
    await h.IOUtils.write(destination, new Uint8Array(plain), { mode: 'create' });
    progress?.(100);
    return timing;
  } finally {
    wire.fill(0, Math.max(0, count - 32), count);
    await reader?.cancel().catch(() => {});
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
  observe?: (bytes: number, elapsed: number) => void,
) {
  if (!Number.isSafeInteger(m.sizeBytes) || m.sizeBytes < 8 || m.sizeBytes > maximum)
    throw new GateError('invalid_size');
  const length = r.headers.get('Content-Length');
  if (!r.body || ((length !== null || !allowChunked) && length !== String(m.sizeBytes))) {
    await r.body?.cancel().catch(() => {});
    throw new GateError('invalid_size');
  }
  const reader = r.body.getReader();
  const started = Date.now();
  let local = 0;
  let written = 0,
    last = -1;
  try {
    await h.IOUtils.write(destination, new Uint8Array(), { mode: 'create' });
    if (observe) local = Date.now() - started;
    // Coalesce small network chunks to reduce native file opens and IPC.
    const block = new Uint8Array(Math.min(256 * 1024, m.sizeBytes));
    let used = 0;
    const flush = async () => {
      if (!used) return;
      const before = observe ? Date.now() : 0;
      await h.IOUtils.write(destination, block.subarray(0, used), { mode: 'append' });
      if (observe) local += Date.now() - before;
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
      observe?.(total, Date.now() - started - local);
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
