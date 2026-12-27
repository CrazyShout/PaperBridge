import { readSlice } from './slice.mjs';
import { validPrefix } from './formats.mjs';
import { request } from 'node:http';
import { createReadStream } from 'node:fs';
import { verifiedBody } from './resume.mjs';
import { mountName, loopback, safeFetch, fail, sha, uuid } from './common.mjs';
// Only the first wait for proxy headers is eligible. Cancel the old
// request before starting a replacement under the original deadline.
export async function proxyHeaders(send, signal, check, delay, reserve) {
  if (!delay || signal.aborted) return send(signal);
  const attempt = new AbortController();
  const timer = setTimeout(() => {
    if (!signal.aborted && reserve()) attempt.abort();
  }, delay);
  timer.unref?.();
  try {
    return await send(AbortSignal.any([signal, attempt.signal]));
  } catch (e) {
    if (!attempt.signal.aborted || signal.aborted || e.code !== 'ABORT_ERR') throw e;
  } finally {
    clearTimeout(timer);
  }
  signal.throwIfAborted();
  await check();
  signal.throwIfAborted();
  return send(signal);
}
export class OpenListBackend {
  #nextHeaderRetry = 0;
  #reserveRetry = () => {
    const now = performance.now();
    if (now < this.#nextHeaderRetry) return false;
    this.#nextHeaderRetry = now + 10000;
    return true;
  };
  readSlice = readSlice;
  // Private to this configured mount. Store only OpenList's opaque signature,
  // never raw provider URLs, cookies, credentials, user IDs or authorization.
  #signs = new Map();
  #exactGroups;
  #remember(object, sign) {
    if (sign.length > 512) return;
    this.#signs.delete(object);
    while (this.#signs.size >= 64) this.#signs.delete(this.#signs.keys().next().value);
    const entry = { sign, until: performance.now() + 59 * 60000 };
    this.#signs.set(object, entry);
  }
  hasProxy(object) {
    const v = this.#signs.get(object);
    if (v && v.until <= performance.now()) this.#signs.delete(object);
    return this.#signs.has(object);
  }
  constructor(config, token, { fetch: fetcher = globalThis.fetch } = {}) {
    this.origin = loopback(config.openlistOrigin);
    this.namespace = config.storageNamespace;
    this.mount = mountName(config);
    this.maxBytes = config.maxBytes ?? 67108864;
    this.token = token;
    this.fetch = fetcher;
    this.#exactGroups = new Set(config.lowMemory && config.baiduExactReads === true ? config.groups : []);
    if (
      !/^[A-Za-z0-9_-]{8,64}$/.test(this.namespace) ||
      typeof token !== 'string' ||
      !token.trim() ||
      /[\r\n]/.test(token)
    )
      throw fail(400, 'invalid_backend_config');
  }
  // This optional field is understood by the scoped OpenList overlay.
  // The caller must already have pinned and authorized a published PDF.
  // Never add it to existence checks, writes, packs or raw reads.
  #pdfSize(object, expected, context) {
    if (!this.#exactGroups.size || typeof context.beforeNetwork !== 'function' || !object.endsWith('/op.pdf') ||
        expected?.mimeType !== 'application/pdf' || !Number.isSafeInteger(expected.sizeBytes) ||
        expected.sizeBytes < 1 || expected.sizeBytes > Math.min(104857600, this.maxBytes) ||
        !/^[a-f0-9]{64}$/.test(expected.sha256) || !this.#exactGroups.has(this.validate(object)[3])) return;
    return expected.sizeBytes;
  }
  validate(object) {
    if (typeof object !== 'string') throw fail(400, 'unsafe_cloud_path');
    const parts = object.split('/');
    const bucket = parts.length === 6 && parts[4].startsWith('packs-') && uuid.test(parts[4].slice(6)) &&
      parts[5].endsWith('.bin') && uuid.test(parts[5].slice(0, -4));
    const legacy = parts.length === 7 && /^[A-Z0-9]{8}$/.test(parts[4]) && uuid.test(parts[5]) &&
      ['op.pdf', 'op.bin', 'pack.bin'].includes(parts[6]);
    if (
      (!bucket && !legacy) ||
      parts[0] !== '' ||
      parts[1] !== this.mount ||
      parts[2] !== this.namespace ||
      !/^[1-9][0-9]{0,14}$/.test(parts[3])
    )
      throw fail(400, 'unsafe_cloud_path');
    return parts;
  }
  async api(endpoint, body, headers = {}, context = {}) {
    await context.beforeNetwork?.();
    const r = await safeFetch(
      endpoint === 'get' && context.onLookupHeaders
        ? async (url, options) => {
          const response = await this.fetch(url, options);
          context.onLookupHeaders();
          return response;
        } : this.fetch,
      this.origin + '/api/fs/' + endpoint,
      {
        method: endpoint === 'put' ? 'PUT' : 'POST',
        signal: context.queueSignal ?? context.readSignal,
        headers: {
          Authorization: this.token,
          ...(endpoint === 'put' ? {} : { 'Content-Type': 'application/json' }),
          ...headers,
        },
        ...(endpoint === 'put' && typeof body?.pipe === 'function' ? { duplex: 'half' } : {}),
        body: endpoint === 'put' ? body : JSON.stringify(body),
      },
      1048576,
      endpoint === 'put' && this.maxBytes >= 104857600 ? 480000 : 60000,
    );
    if (!r.ok) throw fail(503, 'cloud_unavailable');
    try {
      return JSON.parse(r.bytes.toString());
    } catch {
      throw fail(503, 'cloud_invalid_response');
    }
  }
  async listing(parent, context = {}, requireTotal = false) {
    const r = await this.api(
      'list',
      { path: parent, password: '', page: 1, per_page: 0, refresh: true },
      {},
      context,
    );
    if (r.code === 200 && r.data?.content === null && r.data.total === 0) return [];
    if (r.code !== 200 || !Array.isArray(r.data?.content)) throw fail(503, 'cloud_ambiguous');
    // Pagination must prove a complete directory; a partial list cannot establish absence.
    if ((requireTotal || r.data.total !== undefined) && r.data.total !== r.data.content.length)
      throw fail(503, 'cloud_ambiguous');
    return r.data.content;
  }
  async locate(object, context = {}) {
    this.validate(object);
    const query = { path: object, password: '' };
    if (context.pdfSize) {
      query.paperbridge_size = context.pdfSize;
      // At most one address lookup, only during an admitted foreground
      // miss with spare memory. Never prime on a retry or a background hint.
      if (context.primeDNS && context.canRetry?.() === true) query.paperbridge_dns = true;
    }
    const r = await this.api('get', query, {}, context);
    if (context.pdfSize) {
      // A denial, rate limit or malformed result cannot trigger a directory scan.
      if (r.code !== 200 || r.data?.is_dir !== false || r.data.name !== 'op.pdf' ||
          r.data.size !== context.pdfSize) throw fail(503, 'cloud_read_failed');
      return r.data;
    }
    if (r.code === 200 && r.data && !r.data.is_dir) return r.data;
    const parent = object.slice(0, object.lastIndexOf('/')),
      entries = await this.listing(parent, context);
    if (entries.some((x) => x.name === 'op.pdf' || x.name === 'op.bin' || x.name === 'pack.bin')) throw fail(503, 'cloud_ambiguous');
    return null;
  }
  async signedProxy(object, context) {
    this.validate(object);
    const cached = context.readHint && !context.refreshHint && this.hasProxy(object);
    let info;
    if (cached) info = this.#signs.get(object);
    else if (!context.refreshHint && (context.initialLookup || context.secondPass) && context.queuedSign)
      info = { sign: context.queuedSign };
    else if (context.initialLookup) {
      // Replace a stalled foreground lookup only before its first headers.
      const attempt = new AbortController();
      let answered = false;
      const timer = setTimeout(() => {
        if (!answered && !context.readSignal.aborted && context.initialLookup.reserve()) attempt.abort();
      }, 3800);
      timer.unref?.();
      try {
        info = await this.locate(object, {
          ...context, primeDNS: true, onLookupHeaders: () => { answered = true; },
          readSignal: AbortSignal.any([attempt.signal, context.readSignal]),
        });
      } catch (e) {
        if (answered || !attempt.signal.aborted || context.readSignal.aborted || e.code !== 'upstream_unavailable') throw e;
        await context.beforeResume();
        context.readSignal.throwIfAborted();
        info = await this.locate(object, context);
      } finally { clearTimeout(timer); }
    } else info = await this.locate(object, context);
    if (!info) throw fail(404, 'cloud_absent');
    if (typeof info.sign !== 'string' || !info.sign) throw fail(503, 'cloud_proxy_sign_missing');
    const proxy = new URL(this.origin + '/p/' + object.slice(1).split('/').map(encodeURIComponent).join('/'));
    proxy.searchParams.set('sign', info.sign);
    // raw_url is intentionally ignored; only OpenList's authenticated same-origin /p proxy may receive credentials.
    await context.beforeNetwork?.();
    return proxy;
  }
  async prepareLink(object, expected, context) {
    this.validate(object);
    if (this.hasProxy(object)) return;
    const url = await this.signedProxy(object, { ...context, pdfSize: this.#pdfSize(object, expected, context) });
    const sign = url.searchParams.get('sign');
    if (context.onLocated?.(sign.length <= 512 ? sign : undefined) === false) return;
    const head = signal => new Promise((resolve, reject) => {
      const req = request(url, {
        method: 'HEAD',
        headers: { Authorization: this.token },
        signal,
      }, resolve);
      req.on('error', reject);
      req.end();
    });
    // Give the HEAD its own budget. A slow directory lookup must not
    // consume all of the proxy's first response window.
    const deadline = AbortSignal.timeout(context.background && !context.secondPass ? 3400 : 12000);
    const response = await head(context.queueSignal ? AbortSignal.any([context.queueSignal, deadline]) : deadline);
    try {
      const length = response.headers['content-length'];
      if (response.statusCode !== 200 || response.headers['content-range'] !== undefined ||
          (length !== undefined && length !== String(expected.sizeBytes))) {
        context.onRejected?.();
        throw fail(503, 'cloud_read_failed');
      }
      await context.beforeNetwork?.();
      this.#remember(object, url.searchParams.get('sign'));
    } finally {
      response.destroy();
    }
  }
  async readVerified(object, expected, context = {}, file) {
    if (expected.sizeBytes > this.maxBytes) throw fail(413, 'invalid_size');
    const deadline = context.readSignal ?? AbortSignal.timeout(this.maxBytes >= 104857600 ? 480000 : 60000);
    const signal = context.clientSignal ? AbortSignal.any([context.clientSignal, deadline]) : deadline;
    const open = (proxy, offset, requestSignal = signal) => new Promise((resolve, reject) => {
      const headers = { Authorization: this.token, 'Accept-Encoding': 'identity' };
      if (offset) headers.Range = 'bytes=' + offset + '-' + (expected.sizeBytes - 1);
      const req = request(proxy, { headers, signal: requestSignal }, resolve);
      req.on('error', reject);
      req.end();
    });
    const reused = context.readHint && !context.refreshHint && this.hasProxy(object);
    let replaced = false;
    const reserve = () => {
      if (replaced || (context.canRetry && !context.canRetry()) || !this.#reserveRetry()) return false;
      replaced = true;
      return true;
    };
    const initial = context.beforeResume && context.readHint && !context.refreshHint;
    const pdfSize = initial ? this.#pdfSize(object, expected, context) : undefined;
    const setupStarted = performance.now();
    const url = await this.signedProxy(object, { ...context, pdfSize, readSignal: signal,
      initialLookup: initial && !reused ? { reserve } : undefined });
    let response;
    try {
      context.onProxyReady?.();
      response = await proxyHeaders(s => open(url, 0, s), signal,
        context.beforeResume, initial ? (reused ? 1400 : 2600) : 0, reserve);
      // Only an explicit continuation can accept a partial response.
      // node:http never follows redirects.
      if ((reused || (initial && context.queuedSign)) && [401, 403, 404].includes(response.statusCode)) {
        // A rotated signature may have a shorter lifetime than our hint.
        // Retry once, before accepting any bytes. Never retry redirects.
        this.#signs.delete(object);
        response.destroy();
        return this.readVerified(object, expected, { ...context, refreshHint: true, readSignal: signal }, file);
      }
      if (response.statusCode !== 200 || response.headers['content-range'] !== undefined)
        throw fail(503, 'cloud_read_failed');
      const length = response.headers['content-length'];
      if (length !== undefined && length !== String(expected.sizeBytes)) throw fail(503, 'object_corrupt');
      let current = url;
      const reopen = async offset => {
        signal.throwIfAborted();
        await context.beforeResume();
        signal.throwIfAborted();
        this.#signs.delete(object);
        // A resumed transfer has just passed a fresh live check. Keep
        // the exact path and byte count, but refresh its signature and
        // never carry the queued signature or a speculative DNS request.
        current = await this.signedProxy(object, { ...context, pdfSize, refreshHint: true, readSignal: signal });
        return open(current, offset);
      };
      // Share the retry budget with link/header recovery. A refused
      // opportunistic retry never prevents a real disconnect from resuming.
      const reserveSlow = () => !signal.aborted && (context.canRetrySlow?.() ?? true) && reserve();
      await verifiedBody(response, expected, file, context.onWritten,
        context.beforeResume ? { reopen, signal, setupMs: performance.now() - setupStarted, reserveSlow } : undefined);
      if (context.readHint && (!reused || current !== url)) this.#remember(object, current.searchParams.get('sign'));
    } catch (e) {
      if (reused) this.#signs.delete(object);
      if (e.code === 'ENOSPC' || e.code === 'EDQUOT') throw fail(507, 'staging_full');
      if (e.status) throw e;
      throw fail(503, 'cloud_read_failed');
    } finally {
      response?.destroy();
    }
  }
  async read(object, context = {}) {
    const proxy = await this.signedProxy(object, context);
    const r = await safeFetch(
      this.fetch,
      proxy.href,
      { headers: { Authorization: this.token } },
      this.maxBytes,
      60000,
    );
    if (!r.ok) throw fail(503, 'cloud_read_failed');
    return r.bytes;
  }
  verify(bytes, expected) {
    if (
      bytes.length !== expected.sizeBytes ||
      sha(bytes) !== expected.sha256 ||
      !validPrefix(bytes, expected.mimeType)
    )
      throw fail(503, 'cloud_readback_mismatch');
  }
  async prepare(object, context = {}) {
    const parts = this.validate(object);
    // Idempotent dedicated-directory preparation makes pre-mkdir crashes recoverable.
    // An unsuccessful mkdir still needs a successful parent listing to establish presence.
    for (let i = 2; i < parts.length - 1; i++) {
      const dir = parts.slice(0, i + 1).join('/');
      const made = await this.api('mkdir', { path: dir }, {}, context);
      if (made.code !== 200) {
        const parent = parts.slice(0, i).join('/');
        const entries = await this.listing(parent, context);
        if (!entries.some((x) => x.name === parts[i] && x.is_dir)) throw fail(503, 'cloud_mkdir_failed');
      }
    }
  }
  async putIfAbsent(object, bytes, expected, context = {}) {
    this.validate(object);
    this.verify(bytes, expected);
    await this.prepare(object, context);
    if (await this.locate(object, context)) return;
    await this.putBody(object, bytes, bytes.length, context);
  }
  // The service has already verified the private staged snapshot from disk.
  async putSnapshot(object, file, expected, context = {}, firstAttempt = false) {
    const parts = this.validate(object);
    if (expected.sizeBytes > this.maxBytes) throw fail(413, 'invalid_size');
    if (parts.length === 6) {
      // Only the most recent directory is remembered. Always establish
      // absence with a complete refreshed listing, including after restart.
      const parent = parts.slice(0, -1).join('/');
      if (this.lastBucket !== parent) await this.prepare(object, context);
      let entries;
      try {
        entries = await this.listing(parent, context, true);
        this.lastBucket = parent;
      } catch (e) {
        this.lastBucket = undefined;
        throw e;
      }
      if (entries.some(x => typeof x?.name !== 'string' || !x.name)) throw fail(503, 'cloud_ambiguous');
      const existing = entries.filter(x => x.name.toLowerCase() === parts[5]);
      if (existing.length) {
        if (existing.length === 1 && existing[0].name === parts[5] && existing[0].is_dir === false) return;
        throw fail(503, 'cloud_ambiguous');
      }
    } else {
      await this.prepare(object, context);
      if (firstAttempt === true) {
        const parent = object.slice(0, object.lastIndexOf('/'));
        const entries = await this.listing(parent, context, true);
        if (entries.length) {
          if (await this.locate(object, context)) return;
          throw fail(503, 'cloud_ambiguous');
        }
      } else if (await this.locate(object, context)) return;
    }
    const source = createReadStream(file);
    try {
      await this.putBody(object, source, expected.sizeBytes, context);
    } finally {
      source.destroy();
    }
  }
  async putBody(object, body, length, context) {
    this.validate(object);
    const uploaded = await this.api(
      'put',
      body,
      {
        'Content-Type': object.endsWith('/op.pdf') ? 'application/pdf' : 'application/octet-stream',
        'File-Path': encodeURIComponent(object),
        'Content-Length': String(length),
        Overwrite: 'false',
        'As-Task': 'false',
      },
      context,
    );
    if (
      uploaded.code !== 200 ||
      (uploaded.data !== null && uploaded.data !== undefined && JSON.stringify(uploaded.data) !== '{}')
    )
      throw fail(503, 'cloud_upload_not_synchronous');
  }
  // Direct users get the same full readback guarantee. The manifest service
  // owns its own independent readback, so it calls putIfAbsent just once.
  async ensure(object, bytes, expected, context = {}) {
    await this.putIfAbsent(object, bytes, expected, context);
    this.verify(await this.read(object, context), expected);
  }
}
