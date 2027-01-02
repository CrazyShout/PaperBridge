import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtemp, mkdir, readdir, writeFile, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID, createDecipheriv } from 'node:crypto';
import { configCheck, sha, fail } from '../common.mjs';
import { OpenListBackend } from '../openlist.mjs';
import { ReadCache, blocks } from '../read-cache.mjs';
import { Spool, verifySnapshot, verifyStream } from '../spool.mjs';
import { enroll, startService } from '../service.mjs';

const bytes = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(1 << 17, 32)]);
const expected = { sizeBytes: bytes.length, sha256: sha(bytes) };
async function setup() {
  const dir = await mkdtemp(path.join(tmpdir(), 'pb-relay-'));
  await mkdir(path.join(dir, 'staging'), { mode: 0o700 });
  return {
    stateDir: dir,
    lowMemory: true,
    storageNamespace: 'test-bridge',
    groups: ['123'],
    port: 0,
    maxSpoolBytes: bytes.length * 2,
    maxBytes: bytes.length,
    openlistOrigin: 'http://127.0.0.1:5244',
    openlistTokenFile: path.join(dir, 'test-token'),
  };
}
test('low memory configuration requires a boolean and one whole transfer reservation', async () => {
  const c = await setup();
  configCheck(c);
  assert.throws(() => configCheck({ ...c, lowMemory: 'true' }), /invalid_low_memory/);
  assert.throws(() => configCheck({ ...c, maxSpoolBytes: 9 }), /invalid_spool_limit/);
});
test('pending upload, retained snapshots, and unlinked downloads share one quota', async () => {
  const c = await setup(),
    spool = new Spool(c);
  const old = path.join(spool.dir, 'retained.pdf');
  await writeFile(old, bytes, { mode: 0o600 });
  const release = await spool.reserve(bytes.length);
  await assert.rejects(
    spool.readScratch(bytes.length, () => {}),
    (e) => e.status === 503 && e.retryAfter === 2,
  );
  release();
  await spool.readScratch(bytes.length, async (file) => {
    await file.writeFile(bytes);
    assert.deepEqual(await readdir(spool.dir), ['retained.pdf']);
    await assert.rejects(spool.reserve(8), /service_busy/);
  });
  const ok = await spool.reserve(bytes.length);
  ok();
  await writeFile(path.join(spool.dir, 'recovered.part'), bytes);
  await assert.rejects(spool.reserve(8), (e) => e.status === 507);
});
test('concurrent admission cannot reserve the same bytes twice', async () => {
  const c = await setup();
  c.maxSpoolBytes = bytes.length;
  const spool = new Spool(c);
  const results = await Promise.allSettled([spool.reserve(bytes.length), spool.reserve(bytes.length)]);
  assert.deepEqual(
    results.map((r) => r.status),
    ['fulfilled', 'rejected'],
  );
  results[0].value();
  await assert.rejects(
    spool.readScratch(bytes.length, async () => {
      throw Object.assign(Error('disk'), { code: 'ENOSPC' });
    }),
    /staging_full/,
  );
  await spool.readScratch(bytes.length, async () => {});
});
test('split headers work, partial, altered, extra bytes and unsafe paths fail closed', async () => {
  const c = await setup(),
    spool = new Spool(c);
  await verifyStream(Readable.from([bytes.subarray(0, 2), bytes.subarray(2)]), expected);
  for (const bad of [
    bytes.subarray(0, -1),
    Buffer.alloc(bytes.length),
    Buffer.concat([bytes, Buffer.from('!')]),
  ])
    await assert.rejects(verifyStream(Readable.from([bad]), expected), /object_corrupt/);
  const p = path.join(spool.dir, 'test.pdf');
  await writeFile(p, Buffer.alloc(bytes.length), { mode: 0o600 });
  await assert.rejects(verifySnapshot(p, expected), /staging_corrupt/);
  await symlink(p, path.join(spool.dir, 'unsafe'));
  await assert.rejects(spool.reserve(8), /unsafe_staging_entry/);
});

async function fixture(t, opts = {}) {
  const c = await setup(),
    objects = new Map();
  Object.assign(c, opts);
  const state = { puts: 0, reads: 0, allow: true, objects };
  const authority = {
    async inspect(_key, g, item, write, parent) {
      if (!state.allow) throw fail(403, 'permission_denied');
      return {
        userId: '1',
        write: true,
        metadata: { key: item, version: 1, parentItemKey: parent ?? null, hasOfficialFile: false },
      };
    },
  };
  const ol = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const chunks = [];
    for await (const b of req) chunks.push(b);
    const body = Buffer.concat(chunks);
    const json = (obj) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(obj));
    };
    if (req.headers.authorization !== 'local-fixture') {
      res.writeHead(401);
      res.end();
      return;
    }
    if (u.pathname.startsWith('/api/fs/')) (state.requests ??= []).push(u.pathname.slice(8));
    if (u.pathname === '/api/fs/put') {
      const name = decodeURIComponent(req.headers['file-path']);
      state.puts++;
      objects.set(name, body);
      state.headers = req.headers;
      return json({ code: 200, data: null });
    }
    if (u.pathname === '/api/fs/mkdir') return json({ code: 200 });
    if (u.pathname === '/api/fs/list') return json({ code: 200, data: { content: [], total: 0 } });
    if (u.pathname === '/api/fs/get' && state.onLookup) await state.onLookup(JSON.parse(body).path);
    if (u.pathname === '/api/fs/get')
      return json(
        objects.has(JSON.parse(body).path) ? { code: 200, data: { sign: 'local' } } : { code: 500 },
      );
    if (!u.pathname.startsWith('/p/') || u.searchParams.get('sign') !== 'local') {
      res.writeHead(400);
      res.end();
      return;
    }
    if (req.method === 'HEAD') {
      state.heads = (state.heads || 0) + 1;
      await state.onHead?.(res);
      res.setHeader('Content-Length', String(bytes.length));
      return res.end();
    }
    state.reads++;
    const raw = objects.get(u.pathname.slice(2));
    if (state.hold) await state.hold(res);
    if (state.revoke) state.allow = false;
    if (state.redirect) {
      res.writeHead(302, { Location: '/not-allowed' });
      return res.end();
    }
    if (state.partial) {
      res.writeHead(206);
      return res.end(raw);
    }
    if (state.split) {
      res.write(raw.subarray(0, 131072));
      await state.split();
      return res.end(state.bad ? Buffer.alloc(raw.length - 131072) : raw.subarray(131072));
    }
    if (state.bad) return res.end(Buffer.alloc(raw.length));
    res.write(raw.subarray(0, 2));
    res.end(raw.subarray(2));
  });
  await new Promise((r) => ol.listen(0, '127.0.0.1', r));
  c.openlistOrigin = 'http://127.0.0.1:' + ol.address().port;
  await writeFile(c.openlistTokenFile, 'local-fixture', { mode: 0o600 });
  const a = await enroll(c, 'local-key', c.groups, { write: true }, { authority });
  // A timed-out node:test can run its hooks while the test body is still
  // waiting on a simulated network event. Track restarts too: the original
  // server may already have been closed, and finally may never be reached.
  const servers = new Set();
  const start = async (config, deps) => {
    t.signal.throwIfAborted();
    const service = await startService(config, deps);
    if (t.signal.aborted) {
      await service.close();
      t.signal.throwIfAborted();
    }
    servers.add(service);
    return service;
  };
  t.after(async () => {
    state.unblock?.();
    try {
      await Promise.all([...servers].map(service => service.close()));
    } finally {
      ol.closeAllConnections();
      await new Promise((r) => ol.close(r));
    }
  });
  const s = await start(c, { authority });
  const root = 'http://127.0.0.1:' + s.port + '/v1/groups/123/items/FILE0001';
  const headers = { Authorization: 'Bearer ' + a.token, Connection: 'close' };
  const put = (op = randomUUID(), key = 'FILE0001') =>
    fetch(root.replace('FILE0001', key), {
      method: 'PUT',
      headers: {
        ...headers,
        'Content-Type': 'application/pdf',
        'X-Content-SHA256': expected.sha256,
        'X-Operation-ID': op,
      },
      body: bytes,
    });
  const get = (signal, wait = false) =>
    fetch(root + '/content', {
      headers: wait ? { ...headers, 'X-PaperBridge-Reader': '1/test-bridge' } : headers,
      signal,
    });
  return { authority, headers, root, s, c, state, put, get, start, stage: path.join(c.stateDir, 'staging') };
}
test('new publication, replay, independent readback and peer retrieval through native HTTP', async (t) => {
  const f = await fixture(t),
    id = randomUUID();
  assert.equal((await f.put(id)).status, 200);
  assert.equal((await f.put(id)).status, 200);
  assert.equal(f.state.puts, 1);
  assert.equal(f.state.reads, 1);
  assert.equal(f.state.headers.overwrite, 'false');
  const r = await f.get();
  assert.equal(r.status, 200);
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), bytes);
  assert.deepEqual(await readdir(f.stage), []);
});
test('bad remote candidate is never committed and retry reuses the first operation', async (t) => {
  const f = await fixture(t),
    id = randomUUID();
  f.state.bad = true;
  assert.equal((await f.put(id)).status, 503);
  assert.equal(f.s.store.manifest('123/FILE0001'), null);
  assert.equal(f.s.store.operation(id).state, 'orphan');
  assert.deepEqual(f.state.requests.slice(4), ['list', 'put', 'get']);
  f.state.requests = [];
  const file = path.join(f.stage, id + '.pdf');
  assert.deepEqual(await readFile(file), bytes);
  f.state.bad = false;
  assert.equal((await f.put(id)).status, 200);
  assert.equal(f.state.puts, 1);
  assert.deepEqual(f.state.requests.slice(4), ['get', 'get']);
  assert.deepEqual(await readFile(file), bytes);
});
for (const problem of ['partial', 'redirect', 'bad', 'revoke']) {
  test('verify before delivery and release the read slot after ' + problem, async (t) => {
    const f = await fixture(t);
    assert.equal((await f.put()).status, 200);
    f.state[problem] = true;
    const res = await f.get();
    assert.equal(res.status, problem === 'revoke' ? 403 : 503);
    assert.equal(res.headers.get('content-type'), 'application/json');
    assert.ok(!(await res.text()).includes('%PDF-'));
    f.state[problem] = false;
    f.state.allow = true;
    assert.equal((await f.get()).status, 200);
    assert.deepEqual(await readdir(f.stage), []);
  });
}
test('one active download, reply busy with retry hint for the next reader', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.put()).status, 200);
  const { promise, resolve } = Promise.withResolvers();
  const hold = Promise.withResolvers();
  f.state.unblock = hold.resolve;
  f.state.hold = () => {
    resolve();
    return hold.promise;
  };
  const read = f.get();
  await promise;
  const next = await f.get();
  assert.equal(next.status, 503);
  assert.equal(next.headers.get('retry-after'), '2');
  f.state.unblock();
  assert.equal((await read).status, 200);
});
test('revoked publisher cannot commit even after successful upload and readback', async (t) => {
  const f = await fixture(t);
  f.state.revoke = true;
  assert.equal((await f.put()).status, 403);
  assert.equal(f.state.puts, 1);
  assert.equal(f.s.store.manifest('123/FILE0001'), null);
});
test('disconnected reader releases its scratch space and a later request can retry', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.put()).status, 200);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.state.unblock = release.resolve;
  f.state.hold = () => {
    entered.resolve();
    return release.promise;
  };
  const controller = new AbortController();
  const reading = f.get(controller.signal);
  await entered.promise;
  controller.abort();
  await assert.rejects(reading, (error) => error.name === 'AbortError');
  release.resolve();
  // The remote read may still be unwinding after the client abort.
  let response;
  for (let i = 0; i < 40; i++) {
    response = await f.get();
    if (response.ok) break;
    assert.deepEqual(await response.json(), { error: 'service_busy' });
    await new Promise((done) => setTimeout(done, 25));
  }
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  assert.deepEqual(await readdir(f.stage), []);
  assert.equal(f.state.puts, 1);
});

test('an altered snapshot blocks a retry before another provider request', async (t) => {
  const f = await fixture(t);
  const op = randomUUID();
  f.state.bad = true;
  assert.equal((await f.put(op)).status, 503);
  f.state.bad = false;
  const different = Buffer.from(bytes);
  different[different.length - 1] ^= 1;
  await writeFile(path.join(f.stage, op + '.pdf'), different);
  const res = await f.put(op);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: 'staging_corrupt' });
  assert.equal(f.state.puts, 1);
  assert.equal(f.state.reads, 1);
  assert.equal(f.s.store.manifest('123/FILE0001'), null);
});

test('download refuses a full staging area before calling the provider', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.put()).status, 200);
  await writeFile(path.join(f.stage, 'held.pdf'), Buffer.alloc(f.c.maxSpoolBytes), { mode: 0o600 });
  const res = await f.get();
  assert.equal(res.status, 507);
  assert.deepEqual(await res.json(), { error: 'staging_full' });
  assert.equal(f.state.reads, 1);
  assert.deepEqual(await readdir(f.stage), ['held.pdf']);
});

test('eight bound readers share one slot and overflow gets retry guidance', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.put()).status, 200);
  const entered = Promise.withResolvers(),
    hold = Promise.withResolvers();
  f.state.unblock = hold.resolve;
  f.state.hold = () => {
    entered.resolve();
    return hold.promise;
  };
  const requests = [f.get(undefined, true)];
  await entered.promise;
  for (let i = 0; i < 8; i++) requests.push(f.get(undefined, true));
  try {
    const busy = await Promise.race(requests);
    assert.equal(busy.status, 503);
    assert.equal(busy.headers.get('retry-after'), '2');
    assert.equal(f.state.reads, 2);
  } finally {
    hold.resolve();
  }
  const responses = await Promise.all(requests);
  const ok = responses.filter((r) => r.ok);
  assert.equal(ok.length, 8);
  for (const r of ok) assert.deepEqual(Buffer.from(await r.arrayBuffer()), bytes);
  assert.deepEqual(await readdir(f.stage), []);
});
test('a queued reader cannot use a grant revoked before admission', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.put()).status, 200);
  const entered = Promise.withResolvers(),
    hold = Promise.withResolvers();
  f.state.unblock = hold.resolve;
  f.state.hold = () => {
    entered.resolve();
    return hold.promise;
  };
  const active = f.get(undefined, true);
  await entered.promise;
  const next = f.get(undefined, true);
  f.state.allow = false;
  hold.resolve();
  for (const r of await Promise.all([active, next])) assert.equal(r.status, 403);
  assert.equal(f.state.reads, 2);
});

test('first peer reuses verified upload without bypassing current access', async (t) => {
  const f = await fixture(t, { readCacheBytes: bytes.length });
  assert.equal((await f.put()).status, 200);
  const get = async () => {
    const r = await f.get(undefined, true);
    assert.equal(r.headers.get('x-paperbridge-cache'), 'hit');
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), bytes);
  };
  await get();
  await get();
  assert.equal(f.state.reads, 1);
  f.state.allow = false;
  const denied = await f.get(undefined, true);
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error, 'permission_denied');
  f.state.allow = true;
  await get();
  assert.deepEqual(await readdir(f.stage), []);
});
test('corrupted cache, absolute expiry and competing scratch reservations discard descriptors', async (t) => {
  const c = await setup(),
    spool = new Spool(c);
  let now = 0;
  const cache = new ReadCache(spool, bytes.length, () => now);
  const e = { object: 'test', manifest: expected };
  t.after(() => cache.close());
  const add = async () => {
    const slot = await spool.openScratch(bytes.length);
    await slot.file.writeFile(bytes);
    await cache.remember(e, slot);
    return slot;
  };
  const first = await add();
  await first.file.write(Buffer.from('bad'), 0, 3, 20);
  assert.equal(await cache.hit(e), undefined);
  assert.equal(first.file.fd, -1);
  const second = await add();
  const hit = await cache.hit(e);
  await verifyStream(blocks(hit.file, hit.size), expected);
  now = 3599999;
  await cache.remember(e, hit);
  now += 2;
  assert.equal(await cache.hit(e), undefined);
  assert.equal(second.file.fd, -1);
  const third = await add();
  const release = await spool.reserve(c.maxSpoolBytes);
  assert.equal(third.file.fd, -1);
  release();
  assert.equal(cache.bytes, 0);
});
test('server misses once after restart, then serves queued readers with fresh authorization', async (t) => {
  const f = await fixture(t, { readCacheBytes: bytes.length });
  assert.equal((await f.put()).status, 200);
  await f.s.close();
  const r = await f.start(f.c, { authority: f.authority });
  try {
    const responses = await Promise.all(
      Array.from({ length: 8 }, () =>
        fetch('http://127.0.0.1:' + r.port + '/v1/groups/123/items/FILE0001/content', {
          headers: { ...f.headers, 'X-PaperBridge-Reader': '1/test-bridge' },
        }),
      ),
    );
    assert.equal(responses.filter((x) => x.headers.get('X-PaperBridge-Cache') === 'hit').length, 7);
    for (const response of responses) assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    assert.equal(f.state.reads, 2);
  } finally {
    await r.close();
  }
});
test('reject ambiguous automatic sponsor and excessive cache settings', async () => {
  const config = await setup();
  for (const opts of [
    { autoRenewSponsor: '7' },
    { memberPort: 12345, autoRenewSponsor: true },
    { readCacheBytes: bytes.length + 1 },
    { readCacheBytes: 1, warmRecent: 1 },
    { warmLinks: 1 },
    { warmLinks: 13, autoRenewSponsor: '1', memberPort: 23190 },
    { warmLinks: 1.5, autoRenewSponsor: '1', memberPort: 23190 },
    { warmLinks: 1, lowMemory: false, autoRenewSponsor: '1', memberPort: 23190 },
    { lowMemory: false, readCacheBytes: 10 },
  ]) {
    assert.throws(() => configCheck({ ...config, ...opts }));
  }
});

test('startup prefetch requires live sponsor and item checks, clients still need their own grant', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.put()).status, 200);
  await f.s.close();
  const config = {
    ...f.c,
    readCacheBytes: bytes.length,
    warmRecent: 1,
    autoRenewSponsor: '1',
    memberPort: 23190,
  };
  let checks = 0;
  const authority = {
    inspect: async (...args) => {
      if (args[5]?.requireAdmin) checks++;
      return f.authority.inspect(...args);
    },
  };
  const s = await f.start(config, { authority });
  try {
    await s.warmed;
    assert.equal(checks, 2);
    assert.equal(f.state.reads, 2);
    const url = 'http://127.0.0.1:' + s.port + '/v1/groups/123/items/FILE0001/content';
    f.state.allow = false;
    assert.equal((await fetch(url, { headers: f.headers })).status, 403);
    f.state.allow = true;
    const ok = await fetch(url, { headers: f.headers });
    assert.equal(ok.headers.get('X-PaperBridge-Cache'), 'hit');
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), bytes);
    assert.equal(f.state.reads, 2);
  } finally {
    await s.close();
  }
});

test('oversized reads share only an adjacent queue slot, expire immediately and recheck each member', async (t) => {
  const f = await fixture(t, { readCacheBytes: bytes.length - 1 });
  assert.equal((await f.put()).status, 200);
  const entered = Promise.withResolvers(),
    hold = Promise.withResolvers();
  f.state.unblock = hold.resolve;
  f.state.hold = () => {
    entered.resolve();
    return hold.promise;
  };
  const first = f.get(undefined, true);
  await entered.promise;
  let checks = 0;
  const inspect = f.authority.inspect.bind(f.authority);
  f.authority.inspect = (...args) => {
    if (args[5]?.fresh) checks++;
    return inspect(...args);
  };
  const group = [first, ...Array.from({ length: 5 }, () => f.get(undefined, true))];
  await new Promise((r) => setTimeout(r, 80));
  hold.resolve();
  const responses = await Promise.all(group);
  for (const r of responses) assert.deepEqual(Buffer.from(await r.arrayBuffer()), bytes);
  assert.equal(responses.filter((r) => r.headers.get('X-PaperBridge-Cache') === 'shared').length, 5);
  assert.equal(checks, 6);
  assert.equal(f.state.reads, 2);
  assert.equal((await f.get(undefined, true)).status, 200);
  assert.equal(f.state.reads, 3);
});

test('custom mount is used for publication, retrieval and record auditing', async (t) => {
  const f = await fixture(t, { openlistMount: 'lab_docs-1' });
  assert.equal((await f.put()).status, 200);
  const record = f.s.store.manifest('123/FILE0001');
  assert.ok(record.object.startsWith('/lab_docs-1/'));
  assert.deepEqual(Buffer.from(await (await f.get()).arrayBuffer()), bytes);
  const { auditRecords } = await import('../integrity.mjs');
  assert.deepEqual(auditRecords(f.s.store.db, f.c), { invalidManifests: 0, invalidOperations: 0 });
  assert.equal(auditRecords(f.s.store.db, { ...f.c, openlistMount: 'other' }).invalidManifests, 1);
  for (const openlistMount of ['../other', 'space name', 'a/b', '/', '', null])
    assert.throws(() => configCheck({ ...f.c, openlistMount }), /invalid_openlist_mount/);
  for (const memberUser of ['-oProxy', 'root', 'a@b', 'user name', ''])
    assert.throws(() => configCheck({ ...f.c, memberUser }), /invalid_member_user/);
});
for (const [mimeType,body] of [
  ['text/html',Buffer.from('<!DOCTYPE html><html><body>snapshot</body></html>')],
  ['image/png',Buffer.from('89504e470d0a1a0a0000000d49484452','hex')],
  ['image/jpeg',Buffer.from('ffd8ffdb0102030405','hex')],
  ['image/gif',Buffer.from('GIF89a0000')],
  ['image/webp',Buffer.from('RIFF1234WEBP')],
]) test('stored file type is checked against Zotero and read back safely: '+mimeType,async t=>{
  const f=await fixture(t,{readCacheBytes:4096})
  const root='http://127.0.0.1:'+f.s.port+'/v1/groups/123'
  const send=(data,type=mimeType)=>fetch(root+'/items/FILE0001',{method:'PUT',headers:{
    ...f.headers,'Content-Type':type,'X-Content-SHA256':sha(data),'X-Operation-ID':randomUUID()},body:data})
  assert.equal((await send(body)).status,415)
  const prior=f.authority.inspect
  f.authority.inspect=async(...args)=>{
    const r=await prior(...args);r.metadata.mimeType=mimeType;r.visible=new Set(['FILE0001']);return r
  }
  assert.equal((await send(Buffer.alloc(body.length))).status,422)
  const pub=await send(body)
  assert.equal(pub.status,200)
  assert.equal((await pub.json()).mimeType,mimeType)
  assert.equal(f.state.puts,1)
  assert.equal(f.state.reads,1)
  assert.match([...f.state.objects.keys()][0],/\/op\.bin$/)
  const legacy=await fetch(root+'/changes?since=0',{headers:f.headers})
  assert.equal((await legacy.json()).entries.length,0)
  const current=await fetch(root+'/changes?since=0',{headers:{...f.headers,'X-PaperBridge-Formats':'2'}})
  assert.equal((await current.json()).entries[0].mimeType,mimeType)
  const res=await f.get(undefined,true)
  assert.equal(res.status,200)
  assert.equal(res.headers.get('content-type'),'application/octet-stream')
  assert.deepEqual(Buffer.from(await res.arrayBuffer()),body)
  assert.equal((await import('../integrity.mjs')).auditRecords(f.s.store.db,f.c).invalidOperations,0)
})

function sealed(f, signal) {
  return fetch(f.root + '/content', {
    headers: { ...f.headers, 'X-PaperBridge-Reader': '1/test-bridge',
      'X-PaperBridge-SHA256': expected.sha256, 'X-PaperBridge-Sealed': '1' },
    signal,
  });
}
test('sealed reader overlaps provider read, retains the key until authorization and supports legacy readers', async t => {
  const f = await fixture(t);
  assert.equal((await f.put()).status, 200);
  const hold = Promise.withResolvers();
  f.state.unblock = hold.resolve;
  f.state.split = () => hold.promise;
  const r = await sealed(f, AbortSignal.timeout(5000));
  assert.equal(r.headers.get('X-PaperBridge-Sealed'), '1');
  const body = r.body.getReader();
  const first = (await body.read()).value;
  assert.ok(first.length && !Buffer.from(first).includes('%PDF-'));
  hold.resolve();
  const chunks = [first];
  for (;;) {
    const {value, done} = await body.read();
    if (done) break;
    chunks.push(value);
  }
  const wire = Buffer.concat(chunks), n = bytes.length;
  assert.equal(wire.length, n + 72);
  const d = createDecipheriv('aes-256-gcm', wire.subarray(n + 40), wire.subarray(n, n + 12));
  d.setAuthTag(wire.subarray(n + 12, n + 28));
  d.setAAD(Buffer.from(expected.sha256, 'hex'));
  assert.deepEqual(Buffer.concat([d.update(wire.subarray(0,n)), d.final()]), bytes);
  const legacy = await f.get(undefined, true);
  assert.equal(legacy.headers.has('X-PaperBridge-Sealed'), false);
  assert.deepEqual(Buffer.from(await legacy.arrayBuffer()), bytes);
});
for (const fault of ['bad','revoke','disconnect']) {
  test('sealed download withholds the trailer and releases the reader on ' + fault, async t => {
    const f = await fixture(t);
    assert.equal((await f.put()).status, 200);
    const hold = Promise.withResolvers();
    f.state.unblock = hold.resolve;
    f.state.split = () => hold.promise;
    const ac = new AbortController();
    const r = await sealed(f, AbortSignal.any([ac.signal,AbortSignal.timeout(5000)]));
    assert.equal(r.headers.get('X-PaperBridge-Sealed'), '1');
    const rd = r.body.getReader();
    let received = (await rd.read()).value.length;
    if (fault === 'bad') f.state.bad = true;
    if (fault === 'revoke') f.state.allow = false;
    if (fault === 'disconnect') ac.abort();
    hold.resolve();
    await assert.rejects(async () => {
      for (;;) {
        const {done,value} = await rd.read();
        if (done) return;
        received += value.length;
      }
    });
    assert.ok(received <= bytes.length);
    f.state.allow = true;
    f.state.bad = false;
    const retry = await f.get(undefined, true);
    assert.deepEqual(Buffer.from(await retry.arrayBuffer()), bytes);
  });
}

test('sealed spool coalesces fragmented writes and advertises only completed writes in sequence', async () => {
  const body = Buffer.concat([bytes, bytes, bytes]);
  const marks = [], chunks = [];
  const file = { async writeFile(b) { chunks.push(Buffer.from(b)); } };
  await verifyStream(Readable.from([body.subarray(0, 5), body.subarray(5, 17), body.subarray(17)]),
    {sizeBytes:body.length,sha256:sha(body)},file,'object_corrupt', n => {
      assert.equal(n,Buffer.concat(chunks).length);
      marks.push(n);
    });
  assert.deepEqual(Buffer.concat(chunks),body);
  assert.deepEqual(marks,[131072,262144,393216,body.length]);
});

test('link warming resolves one signed proxy without reading a PDF, and never grants access', async t => {
  const f = await fixture(t);
  assert.equal((await f.put()).status, 200);
  await f.s.close();
  const c = { ...f.c, warmLinks: 1, autoRenewSponsor: '1', memberPort: 23190, readCacheBytes: bytes.length };
  const s = await f.start(c, {authority:f.authority});
  try {
    await s.warmed;
    assert.equal(f.state.heads,1);
    assert.equal(f.state.reads,1);
    const calls = f.state.requests.length;
    const url = 'http://127.0.0.1:' + s.port + '/v1/groups/123/items/FILE0001/content';
    const headers = { ...f.headers, 'X-PaperBridge-Reader':'1/test-bridge',
      'X-PaperBridge-SHA256':expected.sha256, 'X-PaperBridge-Gzip':'1','Accept-Encoding':'gzip' };
    f.state.allow = false;
    assert.equal((await fetch(url,{headers})).status,403);
    assert.equal(f.state.reads,1);
    f.state.allow = true;
    const miss = await fetch(url,{headers});
    assert.equal(miss.headers.get('x-paperbridge-cache'),'miss');
    assert.deepEqual(Buffer.from(await miss.arrayBuffer()),bytes);
    assert.equal(f.state.requests.length,calls);
    const hit = await fetch(url,{headers});
    assert.equal(hit.headers.get('x-paperbridge-cache'),'hit');
    assert.equal(hit.headers.get('content-encoding'),'gzip');
    assert.deepEqual(Buffer.from(await hit.arrayBuffer()),bytes);
    assert.equal(f.state.reads,2);
  } finally { await s.close(); }
});
test('sealed gzip authenticates compressed content before expansion', async t => {
  const f=await fixture(t);
  assert.equal((await f.put()).status,200);
  const r=await fetch(f.root+'/content',{headers:{...f.headers,
    'X-PaperBridge-Reader':'1/test-bridge','X-PaperBridge-SHA256':expected.sha256,
    'X-PaperBridge-Gzip':'1','X-PaperBridge-Sealed':'1'}});
  assert.equal(r.headers.get('x-paperbridge-gzip'),'1');
  assert.equal(r.headers.get('content-encoding'),null);
  const wire=Buffer.from(await r.arrayBuffer()), n=wire.length-72;
  assert.ok(n>0 && n<bytes.length);
  const d=createDecipheriv('aes-256-gcm',wire.subarray(n+40),wire.subarray(n,n+12));
  d.setAAD(Buffer.from(expected.sha256,'hex'));
  d.setAuthTag(wire.subarray(n+12,n+28));
  const {gunzipSync}=await import('node:zlib');
  assert.deepEqual(gunzipSync(Buffer.concat([d.update(wire.subarray(0,n)),d.final()])),bytes);
});

test('OpenList read hints retry an expired signature once, never follow redirects or survive corruption', async t => {
  let gets = 0, calls = 0, bad = false, code = 200, denied = false;
  const server = http.createServer(async(req,res) => {
    calls++;
    assert.equal(req.headers.authorization, 'fixture');
    if (req.url === '/api/fs/get') {
      req.resume();
      res.end(JSON.stringify({code:200,data:{sign:'test-'+(++gets),is_dir:false}}));
      return;
    }
    const u = new URL(req.url,'http://localhost');
    assert.ok(u.pathname.startsWith('/p/paperbridge/test-bridge/'));
    if (req.method === 'HEAD') {
      res.writeHead(200,{'Content-Length':bytes.length});res.end();return;
    }
    if (u.searchParams.get('sign')==='test-1') { res.writeHead(401);res.end();return; }
    if (code!==200) { res.writeHead(code, {Location:'/unexpected'});res.end();return; }
    res.end(bad ? Buffer.alloc(bytes.length) : bytes);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const cloud = new OpenListBackend({openlistOrigin:'http://127.0.0.1:'+server.address().port,
    storageNamespace:'test-bridge'},'fixture');
  const obj = '/paperbridge/test-bridge/123/FILE0001/'+randomUUID()+'/op.pdf';
  const ctx = {readHint:true,beforeNetwork(){ if(denied)throw fail(403,'denied'); }};
  await cloud.prepareLink(obj,expected,ctx);
  assert.equal(calls,2);
  denied=true;
  await assert.rejects(cloud.readVerified(obj,expected,ctx), /denied/);
  assert.equal(calls,2);
  denied=false;
  await cloud.readVerified(obj,expected,ctx);
  assert.equal(gets,2);
  assert.equal(calls,5);
  await cloud.readVerified(obj,expected,ctx);
  assert.equal(calls,6);
  bad=true;
  await assert.rejects(cloud.readVerified(obj,expected,ctx), /object_corrupt/);
  assert.equal(cloud.hasProxy(obj),false);
  bad=false;
  await cloud.readVerified(obj,expected,ctx);
  assert.equal(gets,3);
  code=302;
  const before=calls;
  await assert.rejects(cloud.readVerified(obj,expected,ctx), /cloud_read_failed/);
  assert.equal(calls,before+1);
  code=403;
  await cloud.prepareLink(obj,expected,ctx);
  const attempts=calls;
  await assert.rejects(cloud.readVerified(obj,expected,ctx), /cloud_read_failed/);
  assert.equal(calls,attempts+3);
  assert.equal(cloud.hasProxy(obj),false);
});

test('handoff signatures refresh at most once and only before accepting the body',async t=>{
  const requests=[];
  let status=401,valid=true;
  const server=http.createServer((req,res)=>{
    req.resume();
    if(req.url==='/api/fs/get'){
      requests.push('lookup');
      res.end(JSON.stringify({code:200,data:{sign:'fresh',is_dir:false}}));
      return;
    }
    const sign=new URL(req.url,'http://localhost').searchParams.get('sign');
    requests.push(sign);
    if(sign==='waiting'){
      res.writeHead(status,{Location:'/unexpected'});
      res.end();
    } else if(valid)res.end(bytes);
    else{res.writeHead(403);res.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const cloud=new OpenListBackend({openlistOrigin:'http://127.0.0.1:'+server.address().port,
    storageNamespace:'test-bridge'},'fixture');
  const read=async (guard=()=>{})=>{
    const obj='/paperbridge/test-bridge/123/FILE0001/'+randomUUID()+'/op.pdf';
    requests.length=0;
    await cloud.readVerified(obj,expected,{
      readHint:true,queuedSign:'waiting',beforeResume:guard,beforeNetwork:guard,
    });
    assert.equal(cloud.hasProxy(obj),true);
  };
  for(status of [401,403,404]){
    await read();
    assert.deepEqual(requests,['waiting','lookup','fresh']);
  }
  valid=false;
  await assert.rejects(read(),/cloud_read_failed/);
  assert.deepEqual(requests,['waiting','lookup','fresh']);
  await assert.rejects(read(()=>{if(requests.length)throw fail(403,'revoked');}),/revoked/);
  assert.deepEqual(requests,['waiting']);
  status=302;
  await assert.rejects(read(),/cloud_read_failed/);
  assert.deepEqual(requests,['waiting']);
});

function pressureClock(t, initial) {
  let room = initial, now = performance.now(), tick;
  t.mock.method(performance, 'now', () => now);
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (fn, ms, ...args) => {
    if (ms !== 1000) return interval(fn, ms, ...args);
    tick = fn;
    return { unref() {} };
  });
  return {
    memoryProbe: () => room * 1024 * 1024,
    async step(next, elapsed = 1000) {
      room = next;
      now += elapsed;
      tick();
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

test('pressure defers startup, recovers once at idle, evicts and still serves foreground reads', {timeout:6000}, async t => {
  const f = await fixture(t);
  assert.equal((await f.put()).status, 200);
  await f.s.close();
  const clock = pressureClock(t, 24);
  const s = await f.start({
    ...f.c, readCacheBytes:bytes.length, warmRecent:1, warmLinks:1,
    autoRenewSponsor:'1', memberPort:23190,
  }, {authority:f.authority, memoryProbe:clock.memoryProbe});
  const get = async expected => {
    const res = await fetch('http://127.0.0.1:' + s.port + '/v1/groups/123/items/FILE0001/content',
      {headers:{...f.headers, 'X-PaperBridge-Reader':'1/test-bridge', 'X-PaperBridge-SHA256':sha(bytes)}});
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('X-PaperBridge-Cache'), expected);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
  };
  try {
    await s.warmed;
    await clock.step(64);
    await clock.step(64, 4999);
    assert.equal(f.state.reads, 1);
    assert.equal(f.state.heads || 0, 0);
    await clock.step(64);
    for (let i = 0; i < 100 && f.state.reads < 2; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(f.state.reads, 2);
    await get('hit');
    await clock.step(64, 10000);
    assert.equal(f.state.reads, 2);
    await clock.step(4);
    await get('miss');
    await get('miss');
    assert.equal(f.state.reads, 4);
  } finally { await s.close(); }
});

test('pressure interrupts only the speculative body and releases its staging charge', {timeout:6000}, async t => {
  const f = await fixture(t);
  assert.equal((await f.put()).status, 200);
  await f.s.close();
  const clock = pressureClock(t, 64);
  const started = Promise.withResolvers(), closed = Promise.withResolvers();
  f.state.hold = res => {
    f.state.hold = undefined;
    res.once('close', closed.resolve);
    started.resolve();
    return closed.promise;
  };
  const s = await f.start({
    ...f.c, readCacheBytes:bytes.length, warmRecent:1, autoRenewSponsor:'1', memberPort:23190,
  }, {authority:f.authority, memoryProbe:clock.memoryProbe});
  try {
    await started.promise;
    await clock.step(6);
    await closed.promise;
    await s.warmed;
    const receiving = Promise.withResolvers(), finish = Promise.withResolvers();
    f.state.unblock = finish.resolve;
    f.state.hold = () => { receiving.resolve(); return finish.promise; };
    const user = fetch('http://127.0.0.1:' + s.port + '/v1/groups/123/items/FILE0001/content',
      {headers:{...f.headers,'X-PaperBridge-Reader':'1/test-bridge','X-PaperBridge-SHA256':expected.sha256}});
    await receiving.promise;
    await clock.step(2);
    finish.resolve();
    const res = await user;
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('X-PaperBridge-Cache'), 'miss');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
    assert.equal(f.state.reads, 3);
  } finally { await s.close(); }
});

test('pressure cancels an in-flight background HEAD and frees the reader', {timeout:6000}, async t => {
  const f = await fixture(t);
  assert.equal((await f.put()).status, 200);
  await f.s.close();
  const clock = pressureClock(t, 64);
  const started = Promise.withResolvers(), closed = Promise.withResolvers();
  f.state.onHead = res => {
    res.once('close', closed.resolve);
    started.resolve();
    return closed.promise;
  };
  const s = await f.start({
    ...f.c, readCacheBytes:bytes.length, warmLinks:1, autoRenewSponsor:'1', memberPort:23190,
  }, {authority:f.authority, memoryProbe:clock.memoryProbe});
  try {
    await started.promise;
    await clock.step(6);
    await closed.promise;
    await s.warmed;
    const res = await fetch('http://127.0.0.1:' + s.port + '/v1/groups/123/items/FILE0001/content',
      {headers:f.headers});
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
    assert.equal(f.state.reads, 2);
  } finally { await s.close(); }
});

test('a slow link yields to its neighbor and is tried once more without opening a body', {timeout:8000}, async t=>{
  const f=await fixture(t);
  for(const key of ['FILE0001','FILE0002']) assert.equal((await f.put(undefined,key)).status,200);
  await f.s.close();
  const order=[];
  f.state.onHead=res=>{
    order.push(res.req.url.split('/').at(-3));
    if(order.length===1) return new Promise(resolve=>res.once('close',resolve));
  };
  const s=await f.start({...f.c,memberPort:23190,warmLinks:2,autoRenewSponsor:'1'},
    {authority:f.authority, memoryProbe:()=>64*1048576});
  try {
    await s.warmed;
    assert.deepEqual(order,['FILE0002','FILE0001','FILE0002']);
    assert.equal(f.state.reads,2);
  } finally {await s.close();}
});

for (const mode of ['overlap','tight','revoked','pressure','stop','reader','lease','proxy failure']) {
  test('idle link scan limits the next check to one candidate: '+mode, {timeout:7000},async t=>{
    const f=await fixture(t);
    for(const key of ['FILE0001','FILE0002','FILE0003'])
      assert.equal((await f.put(undefined,key)).status,200);
    await f.s.close();
    f.state.requests=[];
    const clock=pressureClock(t,mode==='tight'?43:64);
    const start=Promise.withResolvers(),release=Promise.withResolvers(),next=Promise.withResolvers();
    const pending=Promise.withResolvers(),ended=Promise.withResolvers();
    const checks=[],heads=[];
    const inspect=f.authority.inspect;
    let running=0,peak=0,aborted=0;
    f.authority.inspect=async(...args)=>{
      const ctx=args[5];
      if(ctx?.requireAdmin && args[2]){
        assert.ok(ctx.fresh && ctx.queueSignal);
        checks.push(args[2]);
        peak=Math.max(peak,++running);
        try{
          if(checks.length===2){
            next.resolve();
            if(mode==='revoked')throw fail(403,'permission_denied');
            if(mode!=='tight')await Promise.race([pending.promise,new Promise(resolve=>{
              ctx.queueSignal.addEventListener('abort',()=>{aborted++;resolve();},{once:true});
            })]);
            ctx.queueSignal.throwIfAborted();
          }
        }finally{running--;}
      }
      return inspect(...args);
    };
    f.state.onHead=async res=>{
      heads.push(res.req.url.split('/').at(-3));
      if(heads.length===1){
        start.resolve();
        res.once('close',ended.resolve);
        await Promise.race([release.promise,ended.promise]);
        if(mode==='proxy failure')res.statusCode=403;
      }
    };
    f.state.unblock = () => { pending.resolve(); release.resolve(); };
    const s=await f.start({...f.c,readCacheBytes:bytes.length,warmLinks:3,
      autoRenewSponsor:'1',memberPort:23190},{authority:f.authority,memoryProbe:clock.memoryProbe});
    try{
      await start.promise;
      if(mode!=='tight')await next.promise;
      assert.equal(checks.length,mode==='tight'?1:2);
      assert.deepEqual(heads,['FILE0003']);
      assert.equal(f.state.requests.filter(x=>x==='get').length,1);
      if(mode==='pressure')await clock.step(20);
      else if(mode==='stop')await s.close();
      else if(mode==='reader'){
        const res=await fetch('http://127.0.0.1:'+s.port+'/v1/groups/123/items/FILE0001/content',
          {headers:{...f.headers,'X-PaperBridge-Reader':'1/test-bridge','X-PaperBridge-SHA256':sha(bytes)}});
        assert.equal(res.status,200);
        assert.deepEqual(Buffer.from(await res.arrayBuffer()),bytes);
      }else{
        if(mode==='lease')s.store.db.exec('UPDATE sponsor_leases SET until_ms=0');
        release.resolve();
        if(mode==='overlap'){
          await ended.promise;
          assert.equal(running,1);
          assert.equal(f.state.requests.filter(x=>x==='get').length,1);
          pending.resolve();
        }
      }
      await s.warmed;
      const complete=mode==='tight'||mode==='overlap';
      assert.deepEqual(heads,complete?['FILE0003','FILE0002','FILE0001']:['FILE0003']);
      assert.deepEqual(checks,['FILE0003','FILE0002','FILE0001'].slice(0,complete?3:2));
      assert.equal(peak,1);
      assert.equal(running,0);
      assert.equal(aborted,Number(!complete&&mode!=='revoked'));
      assert.equal(f.state.reads,mode==='reader'?4:3);
    }finally{
      pending.resolve();
      release.resolve();
      await s.close();
    }
  });
}

test('four deferred startup HEADs resume serially after reauthorization with no duplicate locates',async t=>{
  const f=await fixture(t);
  const ids=['FILE0001','FILE0002','FILE0003','FILE0004'];
  for(const id of ids) assert.equal((await f.put(undefined,id)).status,200);
  await f.s.close();
  const order=[],grants=[];
  const inspect=f.authority.inspect;
  f.authority.inspect=async(...args)=>{
    if(args[5]?.requireAdmin && args[2])grants.push(args[2]);
    return inspect(...args);
  };
  const timeout=AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal,'timeout',ms=>timeout(ms===3400?70:ms));
  let held=0,peak=0;
  f.state.onHead=async res=>{
    order.push(res.req.url.split('/').at(-3));
    if(order.length<=4) {
      peak=Math.max(peak,++held);
      await new Promise(resolve=>res.once('close',resolve));
      held--;
    }
  };
  f.state.requests=[];
  const s=await f.start({...f.c,memberPort:23190,warmLinks:4,autoRenewSponsor:'1'},
    {authority:f.authority,memoryProbe:()=>64*1048576});
  try{
    await s.warmed;
    const expectedOrder=ids.reverse();
    assert.deepEqual(order,[...expectedOrder,...expectedOrder]);
    assert.deepEqual(grants,order);
    assert.equal(f.state.reads,4);
    assert.equal(peak,1);
    assert.equal(f.state.requests.filter(v=>v==='get').length,4);
  }finally{await s.close();}
});

test('periodic preparation only refreshes expired hints, never refetches a cached body and stops on close', async t => {
  const f = await fixture(t);
  assert.equal((await f.put()).status, 200);
  await f.s.close();
  const c = { ...f.c, warmLinks:1, autoRenewSponsor:'1', memberPort:23190, readCacheBytes:bytes.length };
  let now = performance.now();
  t.mock.method(performance,'now',()=>now);
  const interval = globalThis.setInterval;
  let tick;
  const token = {unref(){}};
  const stopped = new Set();
  const clear = globalThis.clearInterval;
  t.mock.method(globalThis,'setInterval',(fn,ms,...args)=>{
    if(ms===900000){tick=fn;return token;}
    return interval(fn,ms,...args);
  });
  t.mock.method(globalThis,'clearInterval',id=>id===token?stopped.add(id):clear(id));
  const s = await f.start(c,{authority:f.authority});
  try {
    await s.warmed;
    assert.equal(f.state.heads,1);
    tick();
    await new Promise(r=>setImmediate(r));
    assert.equal(f.state.heads,1);
    now+=3600000;
    tick();tick();
    for(let i=0;i<50 && f.state.heads<2;i++)await new Promise(r=>setTimeout(r,10));
    assert.equal(f.state.heads,2);
    assert.equal(f.state.reads,1);
  } finally {await s.close();}
  assert.ok(stopped.has(token));
  tick();
  assert.equal(f.state.heads,2);
});

// Restart to clear upload readbacks and signatures, keeping real loopback
// HTTP, a narrow staging quota and multiple independent immutable objects.
async function queueFixture(t, count = 3) {
  const f = await fixture(t, { readCacheBytes: bytes.length });
  for (const key of ['FILE0001', 'FILE0002', 'FILE0003', 'FILE0004'].slice(0,count))
    assert.equal((await f.put(undefined, key)).status, 200);
  await f.s.close();
  f.s = await f.start(f.c, { authority: f.authority });
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  f.state.unblock = gate.resolve;
  f.state.hold = () => { entered.resolve(); return gate.promise; };
  f.read = (n, signal, digest = expected.sha256) =>
    fetch('http://127.0.0.1:' + f.s.port + '/v1/groups/123/items/FILE000' + n + '/content', {
      headers: { ...f.headers, 'X-PaperBridge-Reader': '1/test-bridge', 'X-PaperBridge-SHA256': digest },
      signal,
    });
  f.calls = [];
  const inspect = f.authority.inspect;
  f.authority.inspect = async (...args) => {
    const ctx = args[5];
    f.calls.push([args[2], ctx.queueSignal ? 'prepare' : ctx.fresh ? 'release' : 'admit']);
    return inspect(...args);
  };
  f.active = f.read(1);
  await entered.promise;
  f.resume = gate.resolve;
  return f;
}
for (const disconnect of [false,true]) {
  test('a queued grant can overlap admission but directory traversal waits for the foreground sign, cancel='+disconnect,
    {timeout:6000},async t=>{
      const f=await fixture(t,{readCacheBytes:bytes.length});
      for(const key of ['FILE0001','FILE0002']) assert.equal((await f.put(undefined,key)).status,200);
      await f.s.close();
      const s=await f.start(f.c,{authority:f.authority});
      const first=Promise.withResolvers(), proceed=Promise.withResolvers(), checked=Promise.withResolvers();
      f.state.unblock = proceed.resolve;
      const paths=[];
      const inspect=f.authority.inspect;
      f.authority.inspect=async(...args)=>{
        if(args[5]?.queueSignal)checked.resolve();
        return inspect(...args);
      };
      f.state.onLookup=async path=>{
        paths.push(path.split('/').at(-3));
        if(paths.length===1){first.resolve();await proceed.promise;}
      };
      const read=(n,signal)=>fetch('http://127.0.0.1:'+s.port+'/v1/groups/123/items/FILE000'+n+'/content',{
        headers:{...f.headers,'X-PaperBridge-Reader':'1/test-bridge','X-PaperBridge-SHA256':expected.sha256},signal,
      });
      const a=read(1);
      await first.promise;
      const ac=new AbortController(),b=read(2,ac.signal);
      try{
        await checked.promise;
        await new Promise(r=>setImmediate(r));
        assert.deepEqual(paths,['FILE0001']);
        if(disconnect) {
          ac.abort();
          await assert.rejects(b);
          await new Promise(r=>setTimeout(r,20));
        }
      }finally{proceed.resolve();}
      assert.deepEqual(Buffer.from(await (await a).arrayBuffer()),bytes);
      if(!disconnect)assert.deepEqual(Buffer.from(await (await b).arrayBuffer()),bytes);
      assert.deepEqual(paths,disconnect?['FILE0001']:['FILE0001','FILE0002']);
      assert.equal(f.state.reads,disconnect?3:4);
    });
}
for (const mode of ['complete','timeout','revoke','disconnect']) {
  test('handoff of an in-flight locator is bounded and never lends authorization: '+mode,
    {timeout:6000},async t=>{
      const f=await queueFixture(t);
      const entered=Promise.withResolvers(),complete=Promise.withResolvers(),promoted=Promise.withResolvers();
      let calls=0;
      const inspect=f.authority.inspect;
      f.authority.inspect=async(...args)=>{
        if(args[2]==='FILE0002' && !args[5]?.queueSignal && !args[5]?.fresh) promoted.resolve();
        return inspect(...args);
      };
      f.state.onLookup=async name=>{
        assert.equal(name.split('/').at(-3),'FILE0002');
        if(++calls===1){
          entered.resolve();
          await complete.promise;
        }
      };
      const ac=new AbortController();
      const task=f.read(2,ac.signal);
      try {
        await entered.promise;
        f.resume();
        await promoted.promise;
        assert.equal((await f.active).status,200);
        if(mode==='disconnect'){
          ac.abort();
          await assert.rejects(task);
          await new Promise(r=>setTimeout(r,30));
          assert.equal(f.state.reads,4);
          return;
        }
        if(mode==='revoke')f.state.allow=false;
        if(mode!=='timeout')complete.resolve();
        const response=await task;
        if(mode==='revoke')assert.equal(response.status,403);
        else assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes);
        assert.equal(calls,mode==='timeout'?2:1);
        assert.equal(f.state.heads??0,0);
      }finally{complete.resolve();f.resume();}
    });
}
test('an expired hint behind a duplicate cannot block preparation during the next turn', {timeout:6000},async t=>{
  const f=await queueFixture(t,4);
  const entered=Promise.withResolvers(), stopped=Promise.withResolvers(), next=Promise.withResolvers();
  const originalSet=globalThis.setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>originalSet(fn,ms===8000?90:ms,...args));
  const heads=[];
  f.state.onHead=async res=>{
    const file=res.req.url.split('/').at(-3);
    heads.push(file);
    if(heads.length===1){
      entered.resolve();
      await new Promise(resolve=>res.once('close',resolve));
      stopped.resolve();
    }else next.resolve();
  };
  const duplicate=f.read(1);
  await new Promise(r=>f.s.server.once('request',r));
  const second=f.read(2);
  await entered.promise;
  const secondCopy=f.read(2), third=f.read(3);
  await stopped.promise;
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(heads,['FILE0002']);
  // A checked-out duplicate has its own turn. Hold the next miss until
  // its successor has been prepared. Never repeat FILE0002's failed HEAD.
  const gate=Promise.withResolvers();
  f.state.hold=async res=>{
    if(res.req.url.includes('FILE0002'))await gate.promise;
  };
  f.resume();
  try {
    await next.promise;
    assert.deepEqual(heads,['FILE0002','FILE0003']);
  }finally{gate.resolve();}
  for(const r of await Promise.all([f.active,duplicate,second,secondCopy,third]))
    assert.deepEqual(Buffer.from(await r.arrayBuffer()),bytes);
  assert.equal(f.calls.filter(([id,op])=>id==='FILE0002'&&op==='prepare').length,1);
});
test('only the FIFO head prepares one signed HEAD and no second body', { timeout: 6000 }, async t => {
  const f = await queueFixture(t);
  const head = Promise.withResolvers();
  f.state.onHead = () => head.resolve();
  const second = f.read(2);
  await head.promise;
  const third = f.read(3);
  await new Promise(resolve => f.s.server.once('request', resolve));
  assert.equal(f.state.heads, 1);
  assert.equal(f.state.reads, 4);
  assert.deepEqual(f.calls, [['FILE0001', 'admit'], ['FILE0002', 'prepare']]);
  f.resume();
  for (const r of await Promise.all([f.active, second, third])) {
    assert.equal(r.status, 200);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), bytes);
  }
  assert.deepEqual(f.calls.filter(c => c[1] === 'release').map(c => c[0]), ['FILE0001','FILE0002','FILE0003']);
  assert.equal(f.state.reads, 6);
});
for (const fault of ['revoked', 'disconnect', 'stalled', 'failed']) {
  test('queue link preparation handles ' + fault, { timeout: 6000 }, async t => {
    const f = await queueFixture(t);
    const head = Promise.withResolvers(), closed = Promise.withResolvers();
    f.state.onHead = async res => {
      res.once('close', closed.resolve);
      head.resolve();
      if (fault === 'failed') res.statusCode = 503;
      if (fault === 'disconnect' || fault === 'stalled') await closed.promise;
    };
    const ac = new AbortController();
    const second = f.read(2, ac.signal);
    await head.promise;
    const lookedUp = f.state.requests.filter(s => s === 'get').length;
    if (fault === 'revoked') f.state.allow = false;
    if (fault === 'disconnect') {
      ac.abort();
      await assert.rejects(second);
      await closed.promise;
    }
    f.resume();
    if (fault === 'revoked') {
      assert.equal((await f.active).status, 403);
      assert.equal((await second).status, 403);
      assert.equal(f.state.reads, 4);
    } else {
      assert.equal((await f.active).status, 200);
      if (fault !== 'disconnect') assert.deepEqual(Buffer.from(await (await second).arrayBuffer()), bytes);
      await closed.promise;
      assert.equal(f.state.reads, fault === 'disconnect' ? 4 : 5);
      // The waiting request can retain its own successfully located
      // signature across cancellation, never an explicitly rejected HEAD.
      if (fault === 'stalled') assert.equal(f.state.requests.filter(s=>s==='get').length,lookedUp);
    }
  });
}
test('a duplicate, unpinned or mismatched queue head never prefetches a link', { timeout: 6000 }, async t => {
  const f = await queueFixture(t);
  const duplicate = f.read(1);
  const mismatch = f.read(2, undefined, '0'.repeat(64));
  const unpinned = fetch('http://127.0.0.1:' + f.s.port + '/v1/groups/123/items/FILE0003/content',
    { headers: { ...f.headers, 'X-PaperBridge-Reader': '1/test-bridge' } });
  f.resume();
  assert.equal((await f.active).status, 200);
  assert.equal((await duplicate).headers.get('X-PaperBridge-Cache'), 'hit');
  assert.equal((await mismatch).status, 409);
  assert.equal((await unpinned).status, 200);
  assert.equal(f.state.heads || 0, 0);
  assert.ok(!f.calls.some(c => c[1] === 'prepare'));
});

test('one checked cache response may drain while the next reader works, still eight total', {timeout:8000}, async t=>{
  const f=await fixture(t,{readCacheBytes:bytes.length*3,maxSpoolBytes:bytes.length*5});
  const keys=['FILE0001','FILE0002','FILE0003'];
  for (const key of keys) assert.equal((await f.put(undefined,key)).status,200);
  const read=i=>fetch(f.root.replace('FILE0001',keys[i])+'/content',{headers:{
    ...f.headers,'X-PaperBridge-Reader':'1/test-bridge','X-PaperBridge-SHA256':expected.sha256,
  }});
  for(let i=0;i<3;i++)await (await read(i)).arrayBuffer();
  const prior=f.state.reads;
  const gates=[Promise.withResolvers(),Promise.withResolvers()];
  f.state.unblock = () => { for (const gate of gates) gate.resolve(); };
  const entered=[Promise.withResolvers(),Promise.withResolvers()];
  let active=0, peak=0, calls=0;
  f.s.server.prependListener('request',(req,res)=>{
    const n=calls++;
    if(n>=2)return;
    const write=res.write;
    res.write=function(...args){
      res.write=write;
      entered[n].resolve();
      peak=Math.max(peak,++active);
      gates[n].promise.then(()=>{
        active--;
        if(!res.destroyed && write.apply(res,args)) res.emit('drain');
      });
      return false;
    };
  });
  const jobs=[];
  try {
    jobs.push(read(0));
    await entered[0].promise;
    jobs.push(read(1));
    await entered[1].promise;
    assert.equal(peak,2);
    for(let i=2;i<8;i++){
      const seen=new Promise(resolve=>f.s.server.once('request',resolve));
      jobs.push(read(i%3));
      await seen;
    }
    const overflow=await read(2);
    assert.equal(overflow.status,503);
    assert.equal((await overflow.json()).error,'service_busy');
    // The foreground can finish first, without admitting a duplicate
    // before the older response has returned the descriptor.
    gates[1].resolve();
    await (await jobs[1]).arrayBuffer();
    assert.equal(f.state.reads,prior);
    f.state.allow=false;
  } finally {for(const gate of gates)gate.resolve();}
  assert.equal((await jobs[0]).status,200);
  for(const r of await Promise.all(jobs.slice(2)))assert.equal(r.status,403);
  assert.equal(f.state.reads,prior);
  f.state.allow=true;
  assert.equal((await read(0)).status,200);
});

test('one link can prepare beyond a queued duplicate, without fetching another body', {timeout:6000},async t=>{
  const f=await queueFixture(t);
  const ready=Promise.withResolvers();
  f.state.onHead=()=>ready.resolve();
  const entered=new Promise(r=>f.s.server.once('request',r));
  const duplicate=f.read(1);
  await entered;
  const cold=f.read(2);
  try {
    await ready.promise;
    assert.equal(f.state.heads,1);
    assert.equal(f.state.reads,4);
    assert.deepEqual(f.calls.filter(c=>c[1]==='prepare'),[['FILE0002','prepare']]);
  } finally {f.resume();}
  for(const r of await Promise.all([f.active,duplicate,cold]))assert.equal(r.status,200);
  assert.deepEqual(f.calls.filter(c=>c[1]==='release').map(c=>c[0]),['FILE0001','FILE0001','FILE0002']);
});
