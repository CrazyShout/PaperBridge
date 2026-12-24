import { stored } from './formats.mjs';
import { safeFetch, fail, sha } from './common.mjs';
const ORIGIN = 'https://api.zotero.org';
export class ZoteroAuthority {
  constructor(config, { fetch: fetcher = globalThis.fetch, now = () => performance.now() } = {}) {
    this.groups = config.groups;
    this.closedMembershipGroups = config.closedMembershipGroups ?? [];
    this.fetch = fetcher;
    this.now = now;
    this.cache = new Map();
    this.deferUntil = 0;
    this.throttles = 0;
    this.inFlight = 0;
    this.pendingGrants = new Map();
  }
  async json(key, p, context = {}) {
    if (
      !/^\/(keys\/current|groups\/[1-9][0-9]{0,14}(\/items(?:\/[A-Z0-9]{8}|\?itemKey=[A-Z0-9]{8}(?:,[A-Z0-9]{8}){0,23}&limit=24))?)$/.test(
        p,
      )
    )
      throw fail(400, 'invalid_official_path');
    await context.beforeNetwork?.();
    if (this.now() < this.deferUntil || this.inFlight >= 4)
      throw Object.assign(fail(503, 'authorization_backoff'), {
        retryAfter: Math.max(1, Math.ceil((this.deferUntil - this.now()) / 1000)),
      });
    this.inFlight++;
    try {
      const r = await safeFetch(
        this.fetch,
        ORIGIN + p,
        { headers: { 'Zotero-API-Key': key, 'Zotero-API-Version': '3', Accept: 'application/json' } },
        1048576,
      );
      const seconds = (name) => {
        const v = r.headers?.get(name);
        return v && /^\d+$/.test(v) && Number.isSafeInteger(Number(v) * 1000) ? Number(v) : 0;
      };
      const backoff = seconds('Backoff');
      const retry = r.status === 429 || r.status === 503 ? seconds('Retry-After') : 0;
      if (r.status === 429) this.throttles = Math.min(6, this.throttles + 1);
      else if (r.ok) this.throttles = 0;
      const delay = Math.max(backoff, retry, r.status === 429 && !retry ? 2 ** this.throttles : 0);
      if (delay) this.deferUntil = Math.max(this.deferUntil, this.now() + delay * 1000);
      if (!r.ok && delay) throw Object.assign(fail(503, 'authorization_backoff'), { retryAfter: delay });
      if (r.status === 401 || r.status === 403 || r.status === 404) throw fail(403, 'permission_denied');
      if (!r.ok) throw fail(503, 'authorization_unavailable');
      return JSON.parse(r.bytes.toString());
    } catch (e) {
      if (e.status === 403 || e.code === 'authorization_backoff') throw e;
      throw fail(503, 'authorization_unavailable');
    } finally {
      this.inFlight--;
    }
  }
  // The batch is an availability hint. Downloads still recheck live access after readback.
  async visible(key, group, items, context) {
    if (
      !this.groups.includes(group) ||
      !items.length ||
      items.length > 24 ||
      items.some((k) => !/^[A-Z0-9]{8}$/.test(k))
    )
      throw fail(400, 'invalid_batch');
    const records = await this.json(
      key,
      '/groups/' + group + '/items?itemKey=' + items.join(',') + '&limit=24',
      context,
    );
    if (!Array.isArray(records) || records.length > items.length) throw fail(503, 'invalid_metadata');
    const visible = new Set();
    const seen = new Set();
    for (const record of records) {
      const d = record?.data;
      if (!d || !items.includes(record.key) || record.key !== d.key || seen.has(record.key))
        throw fail(503, 'invalid_metadata');
      seen.add(record.key);
      if (
        stored(d)
      )
        visible.add(record.key);
    }
    return visible;
  }
  async inspect(key, group, item, write, parent = undefined, context = {}) {
    if (!this.groups.includes(group)) throw fail(403, 'permission_denied');
    const keys = context.packKeys;
    const path = '/groups/' + group;
    let detail = item ? path + '/items/' + item : null;
    if (keys !== undefined) {
      if (item || !write || !context.fresh || !Array.isArray(keys) || keys.length < 2 || keys.length > 8 ||
          keys.some(k => typeof k !== 'string' || !/^[A-Z0-9]{8}$/.test(k)) || new Set(keys).size !== keys.length)
        throw fail(400, 'invalid_pack');
      detail = path + '/items?itemKey=' + keys.join(',') + '&limit=24';
    }
    const prefix = sha(key) + ':' + (context.recipient ? context.issuer + '/' + context.recipient + ':' : '');
    const cacheKey = prefix + group + ':' + (item || '') + ':' + String(parent);
    const cached = this.cache.get(cacheKey);
    if (
      !context.requireAdmin &&
      !context.includeMetadata &&
      !context.batch?.length &&
      !write &&
      !context.fresh &&
      cached &&
      this.now() - cached.at < 60000
    )
      return cached.value;
    const active = this.pendingGrants.get(prefix) ?? new Set();
    const request = { valid: true };
    active.add(request);
    this.pendingGrants.set(prefix, active);
    const startedAt = this.now();
    // A known failure must invalidate every related parent/item/group cache variant.
    this.cache.delete(cacheKey);
    try {
      // File transfers revalidate key, group and item against the same
      // official origin. Overlap independent lookups only with three free
      // slots. No file or grant is released until all three are validated.
      const canOverlap = !!keys || (!!item && (!write || context.includeMetadata));
      const parallelCheck = canOverlap && this.inFlight <= 1 &&
        (context.includeMetadata || context.fresh || context.boundRead);
      let current, response, itemResponse;
      if (parallelCheck) {
        const reads = await Promise.allSettled(
          ['/keys/current', path, detail].map((p) => this.json(key, p, context)),
        );
        for (const r of reads) if (r.status === 'rejected') throw r.reason;
        [current, response, itemResponse] = reads.map((r) => r.value);
      } else current = await this.json(key, '/keys/current', context);
      const sponsor = String(current.userID || '');
      if (context.recipient && (!context.issuer || sponsor !== context.issuer))
        throw fail(403, 'identity_changed');
      const userId = context.recipient || sponsor;
      if (!/^[1-9][0-9]*$/.test(userId)) throw fail(403, 'permission_denied');
      const access = current.access?.groups;
      const rights = access?.[group] ?? access?.all;
      if (rights?.library !== true) throw fail(403, 'permission_denied');
      // Once scope is established the two independent reads can overlap.
      // Wait for both results, including a failed sibling, before releasing the grant.
      const parallel = !parallelCheck && canOverlap && this.inFlight <= 2;
      if (parallel) {
        const pair = await Promise.allSettled([
          this.json(key, path, context),
          this.json(key, detail, context),
        ]);
        for (const result of pair) if (result.status === 'rejected') throw result.reason;
        response = pair[0].value;
        itemResponse = pair[1].value;
      } else if (!parallelCheck) response = await this.json(key, path, context);
      const g = response.data;
      const closed = g?.type === 'PublicClosed' && this.closedMembershipGroups.includes(group) &&
        ['members','admins'].includes(g.fileEditing) && ['members','admins'].includes(g.libraryEditing) &&
        ['members','all'].includes(g.libraryReading);
      if (!g || String(response.id ?? g.id) !== group || !(g.type === 'Private' || closed))
        throw fail(403, 'permission_denied');
      // Official dataserver omits empty arrays; only an absent field means an empty list.
      const admins = Object.hasOwn(g, 'admins') ? g.admins : [],
        members = Object.hasOwn(g, 'members') ? g.members : [];
      if (!Array.isArray(admins) || !Array.isArray(members)) throw fail(403, 'permission_denied');
      // Only a currently enrolled group administrator may sponsor other accounts.
      if (sponsor !== userId && String(g.owner) !== sponsor && !admins.some((x) => String(x) === sponsor))
        throw fail(403, 'permission_denied');
      const admin = String(g.owner) === userId || admins.some((x) => String(x) === userId),
        member = admin || members.some((x) => String(x) === userId);
      const policy = (value) => (value === 'members' && member) || (value === 'admins' && admin);
      if (!member || (context.requireAdmin && !admin)) throw fail(403, 'permission_denied');
      const canWrite = rights.write === true && policy(g.libraryEditing) && policy(g.fileEditing);
      if (write && !canWrite) throw fail(403, 'permission_denied');
      let metadata;
      if (item) {
        const record =
            parallel || parallelCheck ? itemResponse : await this.json(key, detail, context),
          d = record.data;
        if (
          !d ||
          record.key !== item ||
          d.key !== item ||
          !stored(d) ||
          (parent !== undefined && (d.parentItem || null) !== parent)
        )
          throw fail(403, 'attachment_unavailable');
        metadata = {
          key: item,
          version: record.version,
          parentItemKey: d.parentItem || null,
          hasOfficialFile: !!(d.md5 || d.mtime),
          ...(d.contentType !== 'application/pdf' ? { mimeType: d.contentType } : {}),
        };
      }
      const value = { userId, write: canWrite };
      if (keys) {
        const records = parallel || parallelCheck ? itemResponse : await this.json(key, detail, context);
        if (!Array.isArray(records) || records.length !== keys.length) throw fail(409, 'pack_split');
        value.packMetadata = new Map();
        for (const record of records) {
          const d = record?.data;
          if (!stored(d) || !keys.includes(record.key) || record.key !== d.key || value.packMetadata.has(d.key))
            throw fail(409, 'pack_split');
          value.packMetadata.set(d.key, {
            parent: d.parentItem || null, type: d.contentType, official: !!(d.md5 || d.mtime), version: record.version,
          });
        }
      }
      if (context.batch?.length) {
        if (item || write || !context.fresh) throw fail(400, 'invalid_batch');
        value.visible = await this.visible(key, group, context.batch, context);
        for (const k of context.batch)
          if (!value.visible.has(k)) this.cache.delete(prefix + group + ':' + k + ':undefined');
      }
      await context.beforeNetwork?.();
      // Never repopulate a grant after a concurrent fresh denial.
      if (!request.valid) throw fail(503, 'authorization_changed');
      if (metadata && context.includeMetadata) value.metadata = metadata;
      if (!context.includeMetadata) {
        const remember = (id) => {
          if (this.cache.size >= 512) this.cache.delete(this.cache.keys().next().value);
          this.cache.set(id, { at: startedAt, value: { userId, write: canWrite } });
        };
        remember(cacheKey);
        // Only keys actually verified as live, stored PDFs are eligible for
        // short read admission. Never reuse a cached grant for final delivery.
        for (const k of value.visible ?? []) remember(prefix + group + ':' + k + ':undefined');
      }
      return value;
    } catch (e) {
      if (e.code === 'authorization_changed') throw e;
      for (const other of active) other.valid = false;
      for (const entry of this.cache.keys()) if (entry.startsWith(prefix)) this.cache.delete(entry);
      throw e;
    } finally {
      active.delete(request);
      if (!active.size) this.pendingGrants.delete(prefix);
    }
  }
}
