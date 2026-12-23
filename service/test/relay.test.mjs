import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtemp, mkdir, readdir, writeFile, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { configCheck, sha, fail } from '../common.mjs';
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
    if (u.pathname === '/api/fs/get')
      return json(
        objects.has(JSON.parse(body).path) ? { code: 200, data: { sign: 'local' } } : { code: 500 },
      );
    if (!u.pathname.startsWith('/p/') || u.searchParams.get('sign') !== 'local') {
      res.writeHead(400);
      res.end();
      return;
    }
    state.reads++;
    const raw = objects.get(u.pathname.slice(2));
    if (state.hold) await state.hold();
    if (state.revoke) state.allow = false;
    if (state.redirect) {
      res.writeHead(302, { Location: '/not-allowed' });
      return res.end();
    }
    if (state.partial) {
      res.writeHead(206);
      return res.end(raw);
    }
    if (state.bad) return res.end(Buffer.alloc(raw.length));
    res.write(raw.subarray(0, 2));
    res.end(raw.subarray(2));
  });
  await new Promise((r) => ol.listen(0, '127.0.0.1', r));
  c.openlistOrigin = 'http://127.0.0.1:' + ol.address().port;
  await writeFile(c.openlistTokenFile, 'local-fixture', { mode: 0o600 });
  const a = await enroll(c, 'local-key', c.groups, { write: true }, { authority });
  const s = await startService(c, { authority });
  t.after(async () => {
    state.unblock?.();
    await s.close();
    ol.closeAllConnections();
    await new Promise((r) => ol.close(r));
  });
  const root = 'http://127.0.0.1:' + s.port + '/v1/groups/123/items/FILE0001';
  const headers = { Authorization: 'Bearer ' + a.token, Connection: 'close' };
  const put = (op = randomUUID()) =>
    fetch(root, {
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
  return { authority, headers, s, c, state, put, get, stage: path.join(c.stateDir, 'staging') };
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
  const r = await startService(f.c, { authority: f.authority });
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
  const s = await startService(config, { authority });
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
