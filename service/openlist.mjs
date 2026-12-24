import { readSlice } from './slice.mjs';
import { validPrefix } from './formats.mjs';
import { request } from 'node:http';
import { createReadStream } from 'node:fs';
import { verifyStream } from './spool.mjs';
import { mountName, loopback, safeFetch, fail, sha, uuid } from './common.mjs';
export class OpenListBackend {
  readSlice = readSlice;
  constructor(config, token, { fetch: fetcher = globalThis.fetch } = {}) {
    this.origin = loopback(config.openlistOrigin);
    this.namespace = config.storageNamespace;
    this.mount = mountName(config);
    this.maxBytes = config.maxBytes ?? 67108864;
    this.token = token;
    this.fetch = fetcher;
    if (
      !/^[A-Za-z0-9_-]{8,64}$/.test(this.namespace) ||
      typeof token !== 'string' ||
      !token.trim() ||
      /[\r\n]/.test(token)
    )
      throw fail(400, 'invalid_backend_config');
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
      this.fetch,
      this.origin + '/api/fs/' + endpoint,
      {
        method: endpoint === 'put' ? 'PUT' : 'POST',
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
    const r = await this.api('get', { path: object, password: '' }, {}, context);
    if (r.code === 200 && r.data && !r.data.is_dir) return r.data;
    const parent = object.slice(0, object.lastIndexOf('/')),
      entries = await this.listing(parent, context);
    if (entries.some((x) => x.name === 'op.pdf' || x.name === 'op.bin' || x.name === 'pack.bin')) throw fail(503, 'cloud_ambiguous');
    return null;
  }
  async signedProxy(object, context) {
    this.validate(object);
    const info = await this.locate(object, context);
    if (!info) throw fail(404, 'cloud_absent');
    if (typeof info.sign !== 'string' || !info.sign) throw fail(503, 'cloud_proxy_sign_missing');
    const proxy = new URL(this.origin + '/p/' + object.slice(1).split('/').map(encodeURIComponent).join('/'));
    proxy.searchParams.set('sign', info.sign);
    // raw_url is intentionally ignored; only OpenList's authenticated same-origin /p proxy may receive credentials.
    await context.beforeNetwork?.();
    return proxy;
  }
  async readVerified(object, expected, context = {}, file) {
    if (expected.sizeBytes > this.maxBytes) throw fail(413, 'invalid_size');
    const url = await this.signedProxy(object, context);
    let response;
    try {
      response = await new Promise((resolve, reject) => {
        const req = request(
          url,
          {
            headers: { Authorization: this.token },
            signal: AbortSignal.timeout(this.maxBytes >= 104857600 ? 480000 : 60000),
          },
          resolve,
        );
        req.on('error', reject);
        req.end();
      });
      // node:http never follows redirects. Reject partial responses even if a
      // response body could be made to look like a complete smaller document.
      if (response.statusCode !== 200) throw fail(503, 'cloud_read_failed');
      const length = response.headers['content-length'];
      if (length !== undefined && length !== String(expected.sizeBytes)) throw fail(503, 'object_corrupt');
      await verifyStream(response, expected, file);
    } catch (e) {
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
