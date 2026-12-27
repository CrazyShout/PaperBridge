import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { OpenListBackend } from '../openlist.mjs';
import { configCheck, sha } from '../common.mjs';

const file = Buffer.from('%PDF-1.7\nPaperBridge local test');
const pdf = { sizeBytes: file.length, mimeType: 'application/pdf', sha256: sha(file) };
const object = '/paperbridge/fixture-lab/123/FILE0001/' + randomUUID() + '/op.pdf';
const config = { groups: ['123'], lowMemory: true, storageNamespace: 'fixture-lab', baiduExactReads: true };
const allowed = () => ({ readHint: true, beforeNetwork() {}, beforeResume() {}, canRetry: () => true });

async function fixture(t, overrides = {}) {
  const seen = [], calls = [];
  const state = { data: { sign: 'opaque', is_dir: false, name: 'op.pdf', size: file.length,
    raw_url: 'https://invalid.example/ignored' }, code: 200, bytes: file };
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const b of req) parts.push(b);
    assert.equal(req.headers.authorization, 'local-test');
    const url = new URL(req.url, 'http://localhost');
    calls.push([req.method, url.pathname]);
    if (url.pathname === '/api/fs/get') {
      seen.push(JSON.parse(Buffer.concat(parts)));
      if (state.block && seen.length === 1) { state.block.resolve(); return; }
      res.end(JSON.stringify({ code: state.code, data: state.data }));
      return;
    }
    if (!url.pathname.startsWith('/p/')) { res.writeHead(404); res.end(); return; }
    assert.equal(url.searchParams.get('sign'), 'opaque');
    res.setHeader('Content-Length', file.length);
    res.end(state.bytes);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const backend = new OpenListBackend({
    ...config, ...overrides, openlistOrigin: 'http://127.0.0.1:' + server.address().port,
  }, 'local-test');
  return { backend, seen, calls, state };
}

test('Baidu exact reads require explicit low-memory configuration', () => {
  const c = { ...config, stateDir: process.cwd(), openlistOrigin: 'http://127.0.0.1:5244' };
  configCheck(c);
  for (const option of ['true', 1, null, [], {}])
    assert.throws(() => configCheck({ ...c, baiduExactReads: option }), /invalid_exact_reads/);
  assert.throws(() => configCheck({ ...c, lowMemory: false }), /invalid_exact_reads/);
  configCheck({ ...c, lowMemory: false, baiduExactReads: false });
});

test('pinned reads add only size and a bounded DNS hint and keep the signed loopback proxy', async t => {
  const { backend, seen, calls } = await fixture(t);
  await backend.readVerified(object, pdf, allowed());
  assert.deepEqual(seen, [{ path: object, password: '', paperbridge_size: file.length, paperbridge_dns: true }]);
  await backend.readVerified(object, pdf, allowed());
  assert.deepEqual(calls, [['POST', '/api/fs/get'], ['GET', '/p' + object], ['GET', '/p' + object]]);
});

test('unhinted, readback, unsupported group and non-PDF probes keep stock semantics', async t => {
  const { backend, seen } = await fixture(t);
  await backend.locate(object);
  await backend.readVerified(object, pdf, {});
  await backend.readVerified(object.replace('/123/', '/124/'), pdf, allowed());
  await backend.readVerified(object.replace('op.pdf', 'op.bin'), pdf, allowed());
  await backend.readVerified(object, pdf, { ...allowed(), refreshHint: true });
  assert.equal(seen.length, 5);
  for (const q of seen) assert.deepEqual(Object.keys(q), ['path', 'password']);
});

test('stock installation and disabled flag leave request JSON unchanged', async t => {
  for (const option of [false, undefined]) {
    const { backend, seen } = await fixture(t, { baiduExactReads: option });
    await backend.readVerified(object, pdf, allowed());
    assert.deepEqual(seen, [{ path: object, password: '' }]);
  }
});

test('memory pressure suppresses speculative DNS without blocking foreground delivery', async t => {
  const { backend, seen } = await fixture(t);
  await backend.readVerified(object, pdf, { ...allowed(), canRetry: () => false });
  assert.deepEqual(seen, [{ path: object, password: '', paperbridge_size: file.length }]);
});

test('queue hint is metadata-only when promoted, with no extra DNS, HEAD or GET', async t => {
  const { backend, calls, seen } = await fixture(t);
  let sign;
  await backend.prepareLink(object, pdf, { beforeNetwork() {}, onLocated(value) { sign = value; return false; } });
  assert.deepEqual(seen, [{ path: object, password: '', paperbridge_size: file.length }]);
  assert.equal(sign, 'opaque');
  await backend.readVerified(object, pdf, { ...allowed(), queuedSign: sign });
  assert.deepEqual(calls, [['POST', '/api/fs/get'], ['GET', '/p' + object]]);
});

test('background preparation never primes DNS or requests the body', async t => {
  const { backend, calls, seen } = await fixture(t);
  await backend.prepareLink(object, pdf, { beforeNetwork() {}, background: true });
  assert.deepEqual(seen, [{ path: object, password: '', paperbridge_size: file.length }]);
  assert.deepEqual(calls, [['POST', '/api/fs/get'], ['HEAD', '/p' + object]]);
});

for (const bad of [{ name: 'wrong' }, { is_dir: true }, { is_dir: null }, { size: 1 }, { size: String(file.length) },
  { sign: '' }, { code: 403 }, { code: 429 }, { code: 503 }]) {
  test('reject ambiguous exact lookup without list fallback or stale grant ' + JSON.stringify(bad), async t => {
    const { backend, state, calls } = await fixture(t);
    if (bad.code) state.code = bad.code;
    else Object.assign(state.data, bad);
    await assert.rejects(backend.readVerified(object, pdf, allowed()), { status: 503 });
    assert.deepEqual(calls, [['POST', '/api/fs/get']]);
    assert.equal(backend.hasProxy(object), false);
  });
}

test('size alone cannot satisfy the body digest check', async t => {
  const { backend, state } = await fixture(t);
  state.bytes = Buffer.from(file);
  state.bytes[file.length - 1] ^= 1;
  await assert.rejects(backend.readVerified(object, pdf, allowed()), /object_corrupt/);
  assert.equal(backend.hasProxy(object), false);
});

for (const revoke of [false, true]) {
  test('one stalled metadata replacement must check permission again, revoked=' + revoke, async t => {
    const { backend, state, seen, calls } = await fixture(t);
    const set = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => set(fn, ms === 3800 ? 100 : ms, ...args));
    state.block = Promise.withResolvers();
    let rechecks = 0;
    const task = backend.readVerified(object, pdf, { ...allowed(), beforeResume() {
      rechecks++;
      if (revoke) throw Object.assign(Error('revoked'), { status: 403 });
    } });
    await state.block.promise;
    if (revoke) await assert.rejects(task, /revoked/);
    else await task;
    assert.equal(rechecks, 1);
    assert.equal(seen.length, revoke ? 1 : 2);
    assert.equal(calls.length, revoke ? 1 : 3);
    if (!revoke) assert.equal(seen[1].paperbridge_dns, undefined);
  });
}

test('an interrupted exact read renews authorization, signs once more and resumes without priming', async t => {
  const bytes = Buffer.concat([file, Buffer.alloc(198432, 42)]);
  const expected = { ...pdf, sizeBytes: bytes.length, sha256: sha(bytes) };
  const seen = [], ranges = [], saved = [];
  let checks = 0;
  const server = createServer(async (req, res) => {
    const body = [];
    for await (const b of req) body.push(b);
    assert.equal(req.headers.authorization, 'local-test');
    if (req.url === '/api/fs/get') {
      seen.push(JSON.parse(Buffer.concat(body)));
      res.end(JSON.stringify({ code: 200, data: {
        name: 'op.pdf', is_dir: false, size: bytes.length, sign: 'fresh-' + seen.length,
      } }));
      return;
    }
    const u = new URL(req.url, 'http://localhost');
    assert.equal(u.pathname, '/p' + object);
    assert.equal(u.searchParams.get('sign'), 'fresh-' + seen.length);
    ranges.push(req.headers.range);
    if (ranges.length === 1) {
      res.writeHead(200, { 'Content-Length': bytes.length });
      res.write(bytes.subarray(0, 100023), () => setTimeout(() => res.destroy(), 5));
      return;
    }
    assert.equal(checks, 1);
    res.writeHead(206, {
      'Content-Length': bytes.length - 100023,
      'Content-Range': 'bytes 100023-' + (bytes.length - 1) + '/' + bytes.length,
    });
    res.end(bytes.subarray(100023));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const backend = new OpenListBackend({
    ...config, openlistOrigin: 'http://127.0.0.1:' + server.address().port,
  }, 'local-test');
  await backend.readVerified(object, expected, {
    ...allowed(), beforeResume() { checks++; }, onWritten() {},
  }, { async writeFile(b) { saved.push(Buffer.from(b)); } });
  const lookup = { path: object, password: '', paperbridge_size: bytes.length };
  assert.deepEqual(seen, [{ ...lookup, paperbridge_dns: true }, lookup]);
  assert.deepEqual(ranges, [undefined, 'bytes=100023-' + (bytes.length - 1)]);
  assert.deepEqual(Buffer.concat(saved), bytes);
});
