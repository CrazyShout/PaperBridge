import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { Nutstore } from '../plugin/src/nutstore.ts';
import { Transport } from '../plugin/src/transport.ts';
import { Controller } from '../plugin/src/main.ts';
import { validateConfig } from '../plugin/src/state.ts';

const bytes = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(120000, 25)]);
const digest = (b) => createHash('sha256').update(b).digest('hex');

const identity = {
  storageNamespace: 'dav-' + 'a'.repeat(32) + '',
  groupId: '123',
  attachmentKey: 'ATTACH01',
};
const pin = { sha256: digest(bytes), sizeBytes: bytes.length, parentItemKey: 'PARENT01' };
const config = () => ({
  schemaVersion: 1,
  profileId: randomUUID(),
  expectedUserId: '7',
  dataDir: '/pilot',
  storageNamespace: identity.storageNamespace,
  groupIds: ['123'],
  maxBytes: 64000000,
  standardHashes: {},
  autoUpload: false,
  webDAV: { folder: 'PaperBridge-Tests', owner: true, papers: { ATTACH01: pin } },
});
const makeItem = () => ({
  libraryID: 2,
  key: 'ATTACH01',
  id: 11,
  synced: true,
  version: 1,
  parentItem: { key: pin.parentItemKey },
  isPDFAttachment: () => true,
  isStoredFileAttachment: () => true,
  library: { libraryType: 'group', editable: true, filesEditable: true },
  _updateAttachmentStates() {},
});
const base = 'https://dav.jianguoyun.com/dav/PaperBridge-Tests/';
const file = '123-ATTACH01.pdf',
  marker = 'PaperBridge-' + identity.storageNamespace + '.txt';
const local = '/pilot/files/local.pdf';
const reply = (status, body = null, headers = {}) => new Response(body, { status, headers });
function harness(t, extras = {}) {
  const cache = new Map(),
    logins = [],
    calls = [],
    item = makeItem(),
    c = config();
  const flags = { uid: '7', objects: new Map(), ...extras };
  const h = {
    PathUtils: {
      join: (...p) => p.join('/'),
      parent: (p) => p.slice(0, p.lastIndexOf('/')),
      split: (p) => p.split('/'),
    },
    Zotero: {
      Users: { getCurrentUserID: () => flags.uid },
      Groups: { get: () => ({}), getLibraryIDFromGroupID: () => 2, getGroupIDFromLibraryID: () => 123 },
      Prefs: { get: () => false },
      getMainWindow: () => ({
        AbortController,
        btoa,
        File: { createFromFileName: async (path) => cache.get(path) },
      }),
      Reader: { _readers: [] },
      Items: { getByLibraryAndKeyAsync: async () => item, exists: () => true },
      Notifier: { trigger: async () => {} },
      File: {
        pathToFile: (p) => ({
          isSymlink: () => false,
          diskSpaceAvailable: 1e9,
          clone: () => ({ path: p, normalize() {} }),
        }),
      },
      getStorageDirectory: () => ({ path: '/pilot' }),
    },
    Components: {
      classes: {
        '@mozilla.org/login-manager/loginInfo;1': {
          createInstance: () => ({
            init(origin, _, realm, username, password) {
              Object.assign(this, { origin, httpRealm:realm, username, password });
            },
          }),
        },
        '@mozilla.org/security/hash;1': {
          createInstance: () => {
            const h = createHash('sha256');
            return { init() {}, update: (b) => h.update(b), finish: () => h.digest('latin1') };
          },
        },
      },
      interfaces: {},
    },
    Services: {
      uuid: { generateUUID: () => '{' + randomUUID() + '}' },
      logins: {
        findLogins(origin, _, realm) {
          assert.equal(origin, 'chrome://paperbridge');
          assert.equal(realm, 'PaperBridge Nutstore WebDAV v1');
          return logins;
        },
        async addLoginAsync(login) {
          logins.push(login);
        },
        modifyLogin(old, entry) {
          logins[logins.indexOf(old)] = entry;
        },
      },
    },
    IOUtils: {
      async exists(p) {
        return cache.has(p);
      },
      async readJSON(p) {
        return JSON.parse(cache.get(p));
      },
      async writeUTF8(p, s, opts) {
        if (opts.mode === 'create') assert.ok(!cache.has(p));
        cache.set(p, s);
      },
      async read(p, { offset, maxBytes }) {
        return cache.get(p).subarray(offset, offset + maxBytes);
      },
      async write(p, b, opts) {
        cache.set(p, opts.mode === 'append' ? Buffer.concat([cache.get(p), b]) : Buffer.from(b));
      },
      async remove(p) {
        cache.delete(p);
      },
      async stat(p) {
        return { size: cache.get(p).length, type: 'regular', lastModified: 100 };
      },
      async makeDirectory() {},
      async move(a, b) {
        assert.ok(!cache.has(b));
        cache.set(b, cache.get(a));
        cache.delete(a);
      },
      async copy(a, b) {
        cache.set(b, cache.get(a));
      },
    },
    setTimeout(fn, ms) {
      return ms < 90000 ? setImmediate(fn) : setTimeout(fn, ms).unref();
    },
    clearTimeout(timer) {
      clearTimeout(timer);
      clearImmediate(timer);
    },
  };

  const orig = globalThis.fetch;
  globalThis.fetch = async (url, opt) => {
    const name = url.slice(base.length);
    const method = opt.method;
    calls.push({ method, name });
    assert.equal(opt.credentials, 'omit');
    assert.equal(opt.redirect, 'error');
    assert.equal(opt.cache, 'no-store');
    assert.ok(url.startsWith(base));
    assert.ok(!name.includes('/'));
    assert.equal(
      opt.headers.Authorization,
      'Basic ' + btoa((flags.email || 'user@example.invalid') + ':test-secret'),
    );
    const objects = flags.objects;
    if (flags.status) return reply(flags.status, null, flags.headers);
    if (method === 'PROPFIND' && opt.headers.Depth === '1') {
      const root = '/dav/PaperBridge-Tests/';
      const names = ['', ...objects.keys()]
        .map((n) => '<D:response><D:href>' + root + n + '</D:href></D:response>')
        .join('');
      return reply(207, flags.listing ?? '<D:multistatus xmlns:D="DAV:">' + names + '</D:multistatus>');
    }
    if (method === 'PROPFIND')
      return reply(207, '<d:resourcetype xmlns:d="DAV:"><d:collection/></d:resourcetype>');
    if (method === 'GET' || method === 'HEAD') {
      if (!objects.has(name)) return reply(404);
      const o = objects.get(name);
      if (method === 'HEAD') return reply(200, null, { 'Content-Length': String(o.length) });
      const b = Buffer.from(o);
      if (flags.corrupt && name === file) b[16] ^= 1;
      return reply(200, flags.short && name === file ? b.subarray(0, b.length - 1) : b);
    }
    if (method === 'PUT') {
      assert.equal(opt.headers['If-None-Match'], '*');
      const exists = objects.has(name);
      if (exists && !flags.ignorePut) return reply(412);
      objects.set(name, opt.body);
      return reply(exists ? 204 : 201);
    }
    if (method === 'MOVE') {
      const dst = opt.headers.Destination;
      assert.ok(dst.startsWith(base));
      assert.equal(opt.headers.Overwrite, 'F');
      const target = dst.slice(base.length);
      if (objects.has(target) && !flags.ignoreMove) return reply(412);
      objects.set(target, objects.get(name));
      objects.delete(name);
      return reply(201);
    }
    if (method === 'DELETE') {
      assert.match(name, /^PB-[a-f0-9-]+\.tmp$/);
      objects.delete(name);
      return reply(204);
    }
    assert.fail('unexpected request');
  };
  t.after(() => {
    globalThis.fetch = orig;
  });
  const client = new Controller(h, c, {
    schemaVersion: 1,
    profileId: c.profileId,
    userId: '7',
    tasks: {},
    manifests: {},
    conflicts: {},
  });
  client.files.attachmentPath = async () => local;
  const drive = client.transport;
  assert.ok(drive instanceof Nutstore);
  const connect = async () => drive.connect('user@example.invalid', 'test-secret');
  return { cache, client, item, h, c, drive, flags, logins, calls, connect };
}

test('Nutstore confines credentials and pinned metadata to a single group and fixed host', async (t) => {
  const f = harness(t);
  assert.throws(() => new Transport(f.h, f.c), /loopback/);
  for (const patch of [
    { endpoint: 'http://127.0.0.1:1' },
    { oneDrive: {} },
    { sessionToken: '123' },
    { groupIds: ['1', '2'] },
    { storageNamespace: 'other' },
    { maxBytes: 100000000 },
  ]) {
    assert.throws(() => validateConfig({ ...f.c, ...patch }, f.c.dataDir), /invalid_config/);
  }
  for (const patch of [
    { folder: 'folder/' },
    { folder: '..' },
    { folder: '%2e%2e' },
    { folder: 'x?y' },
    { owner: 'yes' },
    { secret: 'x' },
    { papers: {} },
  ]) {
    assert.throws(
      () => validateConfig({ ...f.c, webDAV: { ...f.c.webDAV, ...patch } }, f.c.dataDir),
      /invalid_config/,
    );
  }
  assert.equal(f.client.managed({ ...f.item, key: 'ATTACH02' }), false);
  await assert.rejects(f.drive.manifest({ ...identity, groupId: '9' }), /permission_denied/);
  await assert.rejects(f.drive.manifest({ ...identity, attachmentKey: 'ATTACH02' }), /permission_denied/);
  await assert.rejects(f.drive.connect('a:x@example.invalid', 'bad'), /needs_auth/);
  await assert.rejects(f.drive.validateConnection(), /drive_unbound/);
  assert.equal(f.calls.length, 0);
});
for (const mode of ['put', 'move']) {
  test('probe, publish, readback, missing download and offline reopen via ' + mode, async (t) => {
    const f = harness(t, { ignorePut: mode === 'move' });
    await f.connect();
    assert.equal(f.drive.strategy, mode);
    assert.deepEqual([...f.flags.objects.keys()], [marker]);
    f.cache.set(local, bytes);
    await f.client.publish(f.item);
    assert.equal(f.drive.counters.readbacks, 1);
    assert.equal(f.drive.counters.uploaded, 1);
    assert.equal(digest(f.flags.objects.get(file)), pin.sha256);
    assert.equal(f.flags.objects.size, 2);
    f.cache.delete(local);
    await f.client.ensure(f.item);
    assert.equal(digest(f.cache.get(local)), pin.sha256);
    assert.equal(f.drive.counters.downloaded, 1);
    const n = f.calls.length;
    f.flags.status = 403;
    await f.client.ensure(f.item);
    assert.equal(f.calls.length, n);
    assert.doesNotMatch(
      JSON.stringify(f.client.state) + f.client.statusText(),
      /test-secret|user@example|Basic |OneDrive|Microsoft/,
    );
    assert.equal(f.logins.length, 1);
    await f.client.stop();
  });
}
test('ignore-both servers publish unique objects and discover the same bytes from a fresh member', async (t) => {
  const f = harness(t, { ignorePut: true, ignoreMove: true });
  await f.connect();
  assert.equal(f.drive.strategy, 'unique');
  assert.equal(f.flags.objects.size, 1);
  f.cache.set(local, bytes);
  await f.client.publish(f.item);
  const pdf = [...f.flags.objects.keys()].find((n) => n.endsWith('.pdf'));
  assert.ok(pdf.includes(pin.sha256));
  assert.equal(f.flags.objects.size, 2);
  f.cache.delete(local);
  const member = new Nutstore(f.h, f.c);
  const m = await member.manifest(identity);
  await member.download(identity, m, local);
  assert.equal(digest(f.cache.get(local)), pin.sha256);
  const old = f.flags.objects.get(pdf);
  assert.ok(!f.calls.some((x) => x.method === 'DELETE' && x.name.endsWith('.pdf')));
  const op = randomUUID(),
    target = '/pilot/group-cloud-sync/staging/' + op + '.pdf';
  f.cache.set(target, bytes);
  await member.publish(identity, target, m, op);
  assert.equal(f.flags.objects.get(pdf), old);
  assert.equal(f.flags.objects.size, 3);
});
test('unsafe directory responses are never used as download URLs or evidence of absence', async (t) => {
  const f = harness(t, { ignorePut: true, ignoreMove: true });
  await f.connect();
  f.flags.listing = '<D:multistatus><D:href>https://other.invalid/x</D:href></D:multistatus>';
  await assert.rejects(f.drive.manifest(identity), /dav_protocol/);
  f.flags.listing =
    '<D:multistatus>' + '<D:href>/dav/PaperBridge-Tests/</D:href>'.repeat(750) + '</D:multistatus>';
  await assert.rejects(f.drive.manifest(identity), /dav_listing/);
});
test('a second account only connects to the owner marker and can reuse its own saved credentials', async (t) => {
  const f = harness(t);
  f.c.webDAV.owner = false;
  await assert.rejects(f.connect(), /drive_folder/);
  assert.ok(f.calls.every((x) => x.method === 'GET'));
  f.flags.objects.set(marker, 'mismatch');
  await assert.rejects(f.connect(), /drive_folder/);
  f.flags.objects.set(marker, ['PaperBridge v1', identity.storageNamespace, '123', 'put', ''].join('\n'));
  await f.connect();
  const next = new Nutstore(f.h, f.c);
  await next.validateConnection();
  assert.equal(next.accountTag, f.drive.accountTag);
  await assert.rejects(next.connect('different@example.invalid', 'test-secret'), /account_changed/);
  await assert.rejects(
    new Nutstore(f.h, { ...f.c, profileId: randomUUID() }).validateConnection(),
    /drive_unbound/,
  );
});
test('member removed during publication cannot commit or silently re-create a missing folder', async (t) => {
  const f = harness(t);
  await f.connect();
  f.cache.set(local, bytes);
  f.flags.objects.delete(marker);
  await assert.rejects(f.client.publish(f.item), /drive_folder/);
  await assert.rejects(f.connect(), /drive_folder/);
  assert.equal(f.flags.objects.size, 0);
  assert.deepEqual(f.client.state.manifests, {});
});
test('read-only response blocks file publication and does not erase a working login', async (t) => {
  const f = harness(t);
  await f.connect();
  f.cache.set(local, bytes);
  f.flags.status = 403;
  await assert.rejects(f.client.publish(f.item), /permission_denied/);
  assert.equal(f.drive.connected, false);
  assert.equal(f.logins.length, 1);
  assert.deepEqual(f.client.state.manifests, {});
});
test('checksum mismatch on remote echo leaves the sender and snapshot available', async (t) => {
  const f = harness(t, { corrupt: true });
  await f.connect();
  f.cache.set(local, bytes);
  await assert.rejects(f.client.publish(f.item), /content_conflict/);
  assert.deepEqual(f.client.state.manifests, {});
  assert.equal(digest(f.cache.get(local)), pin.sha256);
  assert.equal(f.drive.counters.uploaded, 0);
  assert.ok([...f.cache.keys()].some((x) => x.includes('staging/')));
});
test('a file with the same length and different contents is never overwritten', async (t) => {
  const f = harness(t);
  await f.connect();
  f.cache.set(local, bytes);
  const changed = Buffer.from(bytes);
  changed[40] ^= 1;
  f.flags.objects.set(file, changed);
  await assert.rejects(f.client.publish(f.item), /content_conflict/);
  assert.equal(f.flags.objects.get(file), changed);
  assert.ok(!f.calls.some((x) => x.name === file && x.method === 'PUT'));
});
test('incomplete or altered downloads never become a readable PDF', async (t) => {
  const f = harness(t, { short: true });
  await f.connect();
  f.flags.objects.set(file, bytes);
  await assert.rejects(f.client.ensure(f.item), /incomplete_download/);
  assert.ok(!f.cache.has(local));
  f.flags.short = false;
  f.flags.corrupt = true;
  await assert.rejects(f.client.ensure(f.item));
  assert.ok(!f.cache.has(local));
});
test('errors are redacted, authorization failure does not persist, rate limits apply across files', async (t) => {
  const f = harness(t, { status: 401 });
  await assert.rejects(f.connect(), /needs_auth/);
  assert.equal(f.logins.length, 0);
  f.flags.status = 429;
  f.flags.headers = { 'Retry-After': '120' };
  await assert.rejects(f.connect(), (e) => e.retryAfterMs === 120000);
  const before = f.calls.length;
  await assert.rejects(f.connect(), /service_busy/);
  assert.equal(f.calls.length, before);
});
test('an unexpected redirect or incorrect account cannot send a second request', async (t) => {
  const f = harness(t, { status: 302, headers: { Location: 'https://example.invalid/' } });
  await assert.rejects(f.connect(), /drive_url/);
  f.flags.uid = '23';
  await assert.rejects(f.connect(), /account_changed/);
  assert.equal(f.calls.length, 1);
});
