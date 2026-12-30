import { lookup } from 'node:dns';
import { Agent, request } from 'node:https';
import { OfficialPool } from './official-pool.mjs';
import { gapMetadata } from './gaps.mjs';
import { stored } from './formats.mjs';
import { safeFetch, fail, sha } from './common.mjs';
const ORIGIN = 'https://api.zotero.org';
// A single resolver entry belongs to this API origin, independent of grants.
// Use the OS resolver and preserve its family, ordering and TLS hostname.
// A slow lookup may use one spare system lookup, never another HTTP request.
export function officialLookup(resolve = lookup, now = () => performance.now()) {
  let cached, flight, pending = 0;
  return function lookupOfficial(host, options, callback) {
    if (host !== 'api.zotero.org') return queueMicrotask(() => callback(fail(400, 'invalid_official_path')));
    const { family = 0, hints = 0, order, verbatim } = options;
    const key = JSON.stringify([family, hints, order, verbatim]);
    const deliver = rows => {
      if (options.all) callback(null, rows.map(({ address, family }) => ({ address, family })));
      else callback(null, rows[0].address, rows[0].family);
    };
    if (cached?.key === key && now() < cached.until) {
      const rows = cached.rows;
      return queueMicrotask(() => deliver(rows));
    }
    if (flight && flight.key !== key)
      return queueMicrotask(() => callback(fail(503, 'resolver_busy')));
    if (!flight) {
      if (pending >= 2) return queueMicrotask(() => callback(fail(503, 'resolver_busy')));
      const token = { key, ...Promise.withResolvers() };
      flight = token;
      let timer, active = 0;
      const expiry = setTimeout(() => {
        if (flight === token) {
          flight = undefined;
          token.reject(fail(503, 'resolver_timeout'));
        }
      }, 12000);
      expiry.unref?.();
      const start = () => {
        if (token !== flight || pending >= 2) return;
        pending++;
        active++;
        const done = (err, rows) => {
          pending--;
          active--;
          if (token !== flight) return;
          if ((err || !rows?.length) && active) return;
          clearTimeout(timer);
          clearTimeout(expiry);
          flight = undefined;
          if (err || !rows?.length) return token.reject(err || fail(503, 'resolver_empty'));
          cached = { key, rows, until: now() + 30000 };
          token.resolve(rows);
        };
        try { resolve(host, { ...options, all: true }, done); }
        catch (e) { done(e); }
      };
      timer = setTimeout(start, 350);
      timer.unref?.();
      token.promise.then(deliver, callback);
      start();
    } else flight.promise.then(deliver, callback);
  };
}

// The relay is long lived. Only the official API can use this pool.
// Keep redirects disabled and let safeFetch enforce its normal body limit.
function officialFetch(agent, url, { headers, signal }) {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      agent, headers: { ...headers, 'Accept-Encoding': 'identity' }, signal,
    }, res => {
      // Consume IncomingMessage directly with boundedBody's async iterator.
      const body = {
        [Symbol.asyncIterator]: () => res[Symbol.asyncIterator](),
        async cancel() { if (!res.readableEnded) res.destroy(); },
      };
      const status = res.statusCode;
      resolve({ status, ok: status >= 200 && status < 300,
        headers: { get: name => res.headers[name.toLowerCase()] }, body });
    });
    req.on('error', reject);
    req.end();
  });
}

export class ZoteroAuthority {
  constructor(config, { fetch: fetcher = globalThis.fetch, now = () => performance.now() } = {}) {
    this.groups = config.groups;
    this.closedMembershipGroups = config.closedMembershipGroups ?? [];
    if (config.lowMemory && fetcher === globalThis.fetch) {
      const lookup = officialLookup();
      this.agent = new Agent({
        lookup, keepAlive: true, scheduling: 'lifo', maxSockets: 4, maxTotalSockets: 4,
        maxFreeSockets: 3, timeout: 30000, maxCachedSessions: 4,
      });
      this.pool = new OfficialPool(lookup, (url, init) => officialFetch(this.agent, url, init));
      this.fetch = (url, init) => this.pool.fetch(url, init);
    } else this.fetch = fetcher;
    this.nextRecovery = 0;
    // Three aggregate timings only. Never retain request paths, API keys,
    // group or attachment identifiers for latency estimation.
    this.headerTimes = Array.from({ length: 3 }, () => ({ samples: 0, ms: 0 }));
    this.now = now;
    this.cache = new Map();
    this.deferUntil = 0;
    this.throttles = 0;
    this.inFlight = 0;
    this.pendingGrants = new Map();
  }
  close() {
    this.pool?.close();
    this.agent?.destroy();
  }
  // A bound desktop checks its session before its first transfer. These
  // two GETs are sequential: do not apply the parallel latency heuristic,
  // and never manufacture a grant when the official API is unavailable.
  async sessionHeaders(url, options, context) {
    const reply = await this.fetch(url, options);
    const clear = () => !options.signal.aborted && context.sessionLive() &&
      this.now() >= this.deferUntil && this.inFlight < 4 && context.canRetry();
    if (context.sessionRetried || ![500, 502, 504].includes(reply.status) || reply.headers.get('Backoff') != null ||
        reply.headers.get('Retry-After') != null || this.now() < this.nextRecovery || !clear())
      return reply;
    // Reserve before yielding so simultaneous connections share one retry.
    context.sessionRetried = true;
    this.nextRecovery = this.now() + 10000;
    await reply.body?.cancel();
    options.signal.throwIfAborted();
    const wait = Promise.withResolvers();
    const timer = setTimeout(wait.resolve, 750);
    options.signal.addEventListener('abort', wait.resolve, { once: true });
    try { await wait.promise; }
    finally {
      clearTimeout(timer);
      options.signal.removeEventListener('abort', wait.resolve);
    }
    options.signal.throwIfAborted();
    await context.beforeNetwork();
    if (!clear()) throw fail(503, 'authorization_unavailable');
    return this.fetch(url, options);
  }
  // The recovery slot is shared by missing headers and an isolated
  // gateway failure. Failed grants and explicit backoff always win.
  async readHeaders(url, options, context, kind) {
    const rate = this.headerTimes[kind];
    const attempt = new AbortController();
    const signal = AbortSignal.any([options.signal, attempt.signal]);
    let sent, early, finished = false;
    const allowed = () => {
      const now = this.now();
      return now >= this.nextRecovery && now >= this.deferUntil && !options.signal.aborted &&
        context.valid() && this.inFlight < 4 && (!context.canRetry || context.canRetry());
    };
    const interrupt = () => {
      if (finished || attempt.signal.aborted || !allowed()) return;
      // Several late responses can indicate shared congestion.
      if (context.triplet && context.completed() !== 2) return;
      this.nextRecovery = this.now() + 10000;
      attempt.abort();
    };
    const timer = setTimeout(interrupt, 1600);
    timer.unref?.();
    const onReused = () => {
      if (finished || sent !== undefined) return;
      sent = this.now();
      if (rate.samples < 3 || sent < this.nextRecovery || !context.canRetry) return;
      const delay = Math.max(kind === 2 ? 680 : 500, Math.ceil(rate.ms * 1.5));
      if (delay >= 1000) return;
      early = setTimeout(() => {
        // Only replace the last outstanding leg of a healthy triplet.
        // Reuse the multiplexed connection. Do not trade moderate
        // variance for another handshake or retry on a draining session.
        if (!context.triplet || (this.agent && !this.pool?.ready)) return;
        interrupt();
      }, delay);
      early.unref?.();
    };
    let response;
    try {
      response = await this.fetch(url, { ...options, signal, onReused });
      if (sent !== undefined && response.ok && !attempt.signal.aborted) {
        const elapsed = Math.max(1, this.now() - sent);
        rate.ms = rate.samples ? rate.ms * .8 + Math.min(elapsed, rate.ms * 2) * .2 : elapsed;
        rate.samples = Math.min(3, rate.samples + 1);
      }
    } catch (error) {
      if (!attempt.signal.aborted || options.signal.aborted) throw error;
    } finally {
      finished = true;
      clearTimeout(early);
      clearTimeout(timer);
    }
    if (response) {
      // A gateway may fail before either companion has finished. Keep
      // the original deadline and allow at most 650 ms for both results.
      // Never retry a denial, redirect, rate limit or partial success.
      if (!context.triplet || !context.canRetry || ![502,504].includes(response.status) ||
          response.headers.get('Backoff') != null || response.headers.get('Retry-After') != null ||
          !allowed() || context.gatewayPending) return response;
      context.gatewayPending = true;
      await response.body?.cancel();
      if (context.completed() !== 2) {
        const wait = Promise.withResolvers();
        const stop = () => wait.resolve();
        const timer = setTimeout(stop, 650);
        options.signal.addEventListener('abort', stop, {once:true});
        try { await Promise.race([context.companions.promise, wait.promise]); }
        finally {
          clearTimeout(timer);
          options.signal.removeEventListener('abort', stop);
        }
      }
      if (!allowed() || context.completed() !== 2) throw fail(503, 'authorization_unavailable');
      this.nextRecovery = this.now() + 10000;
    }
    await context.beforeNetwork?.();
    if (!context.valid() || this.now() < this.deferUntil || options.signal.aborted)
      throw fail(503, 'authorization_unavailable');
    return this.fetch(url, options);
  }
  // Statistics use two fixed, group-scoped version lists. Never let a
  // management request choose an API path, group, filter or page size.
  async paperPage(key, group, kind, keys, beforeNetwork, signal) {
    const path = '/groups/' + group + '/items';
    if (!this.groups.includes(group) || !/^[1-9][0-9]{0,14}$/.test(group))
      throw fail(400, 'invalid_official_path');
    let suffix;
    if (kind === 'attachments') suffix = '?itemType=attachment&format=versions';
    else if (kind === 'parents') suffix = '/top?format=versions';
    else if (kind === 'details' && Array.isArray(keys) && keys.length && keys.length <= 24 &&
      keys.every(k => typeof k === 'string' && /^[A-Z0-9]{8}$/.test(k)))
      suffix = '?itemKey=' + keys.join(',') + '&limit=24';
    else throw fail(400, 'invalid_batch');
    return this.json(key, path + suffix, { beforeNetwork, queueSignal:signal, paperPage:true });
  }
  async json(key, p, context = {}) {
    if (
      !(context.paperPage && /^\/groups\/[1-9][0-9]{0,14}\/items(?:\/top\?format=versions|\?itemType=attachment&format=versions)$/.test(p)) &&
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
      const send = context.valid ? (url, opts) => this.readHeaders(url, opts, context,
        p === '/keys/current' ? 0 : p.includes('/items/') ? 2 : 1)
        : context.sessionLive ? (url, opts) => this.sessionHeaders(url, opts, context) : this.fetch;
      const r = await safeFetch(
        send,
        ORIGIN + p,
        { headers: { 'Zotero-API-Key': key, 'Zotero-API-Version': '3', Accept: 'application/json' },
          signal: context.queueSignal, beforeSend: this.pool ? async () => {
            await context.beforeNetwork?.();
            if (this.now() < this.deferUntil || (context.valid && !context.valid()) ||
                (context.sessionLive && !context.sessionLive())) throw fail(503,'authorization_unavailable');
          } : undefined },
        context.paperPage ? 524288 : 1048576,
      );
      const seconds = (name) => {
        const v = r.headers?.get(name);
        return v && /^\d+$/.test(v) && Number.isSafeInteger(Number(v) * 1000) ? Number(v) : 0;
      };
      const backoff = seconds('Backoff');
      const retry = [429,500,502,503,504].includes(r.status) ? seconds('Retry-After') : 0;
      if (r.status === 429) this.throttles = Math.min(6, this.throttles + 1);
      else if (r.ok) this.throttles = 0;
      const delay = Math.max(backoff, retry, r.status === 429 && !retry ? 2 ** this.throttles : 0);
      if (delay) this.deferUntil = Math.max(this.deferUntil, this.now() + delay * 1000);
      if (!r.ok && delay) throw Object.assign(fail(503, 'authorization_backoff'), { retryAfter: delay });
      if (r.status === 401 || r.status === 403 || r.status === 404) throw fail(403, 'permission_denied');
      if (!r.ok) throw fail(503, 'authorization_unavailable');
      const result = JSON.parse(r.bytes.toString());
      if (context.paperPage) {
        const header = name => {
          const raw = r.headers.get(name);
          if (typeof raw !== 'string' || !/^(0|[1-9][0-9]{0,14})$/.test(raw))
            throw fail(503,'invalid_metadata');
          return Number(raw);
        };
        if (r.status !== 200 || /rel="?next/i.test(r.headers.get('Link') ?? ''))
          throw fail(503,'invalid_metadata');
        return { version:header('Last-Modified-Version'), count:header('Total-Results'), data:result };
      }
      context.completedLeg?.();
      return result;
    } catch (e) {
      context.failed?.();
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
      if (stored(d)) {
        visible.add(record.key);
        context.gapRows?.set(record.key,gapMetadata(record));
      }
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
    const request = { valid: true, failed: false, completed: 0 };
    // Only the device-session endpoint opts into sequential recovery.
    // Key renewal, membership changes, warming and writes keep their policy.
    if (context.checkDeviceSession && context.issuer && context.recipient && item === null &&
        !write && !context.batch && !context.requireAdmin && !context.includeMetadata &&
        !context.queueSignal && context.beforeNetwork && context.canRetry)
      context = { ...context, sessionLive: () => request.valid };
    if (item && !write && !context.includeMetadata && !context.requireAdmin && !context.queueSignal &&
        (context.fresh || context.boundRead))
      context = {
        ...context, valid: () => request.valid && !request.failed,
        failed: () => { request.failed = true; context.companions?.resolve(); },
        completed: () => request.completed,
        completedLeg: () => { if (++request.completed === 2) context.companions?.resolve(); },
      };
    active.add(request);
    this.pendingGrants.set(prefix, active);
    const startedAt = this.now();
    // A known failure must invalidate every related parent/item/group cache variant.
    this.cache.delete(cacheKey);
    try {
      // File transfers revalidate key, group and item against the same
      // official origin. Overlap independent lookups only with three free
      // slots. No file or grant is released until all three are validated.
      // A queued admission uses at most one of four slots. A foreground
      // release can still check its key, group and item in parallel.
      const canOverlap = !context.queueSignal && (!!keys || (!!item && (!write || context.includeMetadata)));
      const parallelCheck = canOverlap && this.inFlight <= 1 &&
        (context.includeMetadata || context.fresh || context.boundRead);
      let current, response, itemResponse;
      if (parallelCheck) {
        if (context.valid) {
          context.triplet = true;
          context.companions = Promise.withResolvers();
        }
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
          ...(context.repair ? {repair:gapMetadata(record)} : {}),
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
        const gapRows=context.gaps ? new Map() : undefined;
        value.visible = await this.visible(key, group, context.batch, gapRows ? {...context,gapRows} : context);
        if (gapRows) value.gaps=gapRows;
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
      // A cancelled hint is not evidence against another active request.
      // A received denial must still invalidate grants even during handoff.
      if (context.queueSignal?.aborted && (e === context.queueSignal.reason ||
          e.code === 'authorization_unavailable')) throw e;
      for (const other of active) other.valid = false;
      for (const entry of this.cache.keys()) if (entry.startsWith(prefix)) this.cache.delete(entry);
      throw e;
    } finally {
      active.delete(request);
      if (!active.size) this.pendingGrants.delete(prefix);
    }
  }
}
