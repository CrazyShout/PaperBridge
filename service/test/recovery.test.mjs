import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir, rename, stat, chmod } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { Store } from '../store.mjs';
import { startService, enroll, renew } from '../service.mjs';
import { inspectState } from '../status.mjs';
import { sha, fail } from '../common.mjs';
import { ZoteroAuthority } from '../zotero.mjs';
import { OpenListBackend } from '../openlist.mjs';

const pdf = Buffer.from('%PDF-synthetic review fixture');
async function setup(t) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'paperbridge-recovery-'));
  const config = {
    stateDir,
    storageNamespace: 'review-test',
    groups: ['123'],
    port: 0,
    openlistOrigin: 'http://127.0.0.1:5244',
    openlistTokenFile: path.join(stateDir, 'openlist-token'),
    maxBytes: 1024,
    maxSpoolBytes: pdf.length,
  };
  await writeFile(config.openlistTokenFile, 'synthetic-only', { mode: 0o600 });
  const state = { userId: '7', ownerWritable: true, allowed: true, cloud: null, puts: 0, reads: 0 };
  const authority = {
    async inspect(key, g, item, write, parent, ctx) {
      if (!state.allowed || (write && !state.ownerWritable)) throw fail(403, 'permission_denied');
      return {
        userId: state.userId,
        write: state.ownerWritable,
        metadata: { key: item, version: 1, parentItemKey: parent ?? null, hasOfficialFile: !!state.legacy },
      };
    },
  };
  const backend = {
    async ensure(object, bytes) {
      state.cloud = bytes;
      state.puts++;
      await state.onWrite?.();
    },
    async read() {
      state.reads++;
      await state.onRead?.();
      if (!state.cloud) throw fail(404, 'cloud_absent');
      return state.cloud;
    },
  };
  const deps = { authority, backend };
  const first = await enroll(config, 'test-enrollment-key', ['123'], { write: true }, deps);
  let service;
  async function stop() {
    await service?.close();
    service = null;
  }
  async function start() {
    service = await startService(config, deps);
    return service;
  }
  t.after(stop);
  const op = randomUUID();
  const url = () => 'http://127.0.0.1:' + service.port;
  const make = (method = 'GET', token = first.token, body = pdf, id = op) =>
    fetch(url() + '/v1/groups/123/items/ABCDEFGH' + (method === 'GET' ? '/content' : ''), {
      method,
      headers: {
        Authorization: 'Bearer ' + token,
        ...(method === 'PUT'
          ? { 'Content-Type': 'application/pdf', 'X-Operation-ID': id, 'X-Content-SHA256': sha(pdf) }
          : {}),
      },
      ...(method === 'PUT' ? { body } : {}),
    });
  return { config, deps, state, first, op, stop, start, make, url, stage: path.join(stateDir, 'staging') };
}
test('expired enrollment can recover its original orphan with a fresh key and no second upload', async (t) => {
  const f = await setup(t);
  const s = await f.start();
  const owner = s.store.session(f.first.token).owner;
  f.state.onWrite = () => s.store.db.exec('UPDATE sessions SET expires=0');
  assert.equal((await f.make('PUT')).status, 401);
  assert.equal(s.store.operation(f.op).state, 'orphan');
  await f.stop();
  let second;
  await renew(
    f.config,
    f.first.token,
    'new-upstream-key',
    async (n) => {
      second = n;
    },
    f.deps,
  );
  const newService = await f.start();
  assert.equal(newService.store.session(second.token).owner, owner);
  assert.equal(newService.store.session(second.token).key, 'new-upstream-key');
  assert.equal((await f.make('GET')).status, 401);
  const response = await fetch(f.url() + '/v1/session', {
    headers: { Authorization: 'Bearer ' + second.token },
  });
  const info = await response.json();
  assert.equal(info.previousTokenSha256, sha(f.first.token));
  assert.ok(info.expiresAt > Date.now());
  assert.equal((await f.make('PUT', second.token)).status, 200);
  assert.equal(f.state.puts, 1);
  assert.equal(newService.store.operation(f.op).state, 'committed');
  assert.equal((await readdir(f.stage)).length, 1);
  await f.stop();
  await assert.rejects(
    renew(f.config, f.first.token, 'new-upstream-key', async () => {}, f.deps),
    /needs_auth/,
  );
});
test('wrong identity, lost write permission and output failure cannot invalidate the old session', async (t) => {
  const f = await setup(t);
  let saves = 0;
  const rotate = () =>
    renew(
      f.config,
      f.first.token,
      'replacement-key',
      async () => {
        saves++;
        throw Error('cannot save');
      },
      f.deps,
    );
  f.state.userId = '8';
  await assert.rejects(rotate(), /permission_denied/);
  f.state.userId = '7';
  f.state.ownerWritable = false;
  await assert.rejects(rotate(), /permission_denied/);
  f.state.ownerWritable = true;
  await assert.rejects(rotate(), /cannot save/);
  assert.equal(saves, 1);
  const s = await f.start();
  assert.equal(s.store.session(f.first.token).key, 'test-enrollment-key');
});
test('a read-only enrollment cannot gain write access during rotation', async (t) => {
  const f = await setup(t);
  const ro = await enroll(f.config, 'read-only-key', ['123'], { write: false }, f.deps);
  let rotated;
  await renew(
    f.config,
    ro.token,
    'new-write-capable-key',
    async (next) => {
      rotated = next;
    },
    f.deps,
  );
  await f.start();
  assert.equal(rotated.write, false);
  assert.equal((await f.make('PUT', rotated.token)).status, 403);
});
test('replays validate body and reuse committed state even when staging quota is full', async (t) => {
  const f = await setup(t);
  await f.start();
  assert.equal((await f.make('PUT')).status, 200);
  assert.deepEqual(await readdir(f.stage), []);
  await writeFile(path.join(f.stage, 'retained-old.pdf'), pdf);
  assert.equal((await f.make('PUT')).status, 200);
  assert.equal((await f.make('PUT', undefined, Buffer.alloc(pdf.length))).status, 422);
  assert.deepEqual(await readdir(f.stage), ['retained-old.pdf']);
  assert.equal(f.state.puts, 1);
});
test('server checks official legacy content before upload and at publication', async (t) => {
  const f = await setup(t);
  f.state.legacy = true;
  await f.start();
  assert.equal((await f.make('PUT')).status, 409);
  assert.equal(f.state.puts, 0);
  f.state.legacy = false;
  f.state.onWrite = () => {
    f.state.legacy = true;
  };
  assert.equal((await f.make('PUT')).status, 409);
  f.config.standardHashes = { '123/ABCDEFGH': sha(pdf) };
  assert.equal((await f.make('PUT')).status, 200);
  assert.equal(f.state.puts, 1);
});
test('download rechecks authorization after the cloud read and does not deliver bytes on revocation', async (t) => {
  const f = await setup(t);
  await f.start();
  await f.make('PUT');
  f.state.onRead = () => {
    f.state.allowed = false;
  };
  const r = await f.make();
  assert.equal(r.status, 403);
  assert.ok(!(await r.text()).includes('synthetic'));
});
test('missing committed cloud object is distinct from an unpublished manifest', async (t) => {
  const f = await setup(t);
  await f.start();
  assert.equal((await f.make()).status, 404);
  await f.make('PUT');
  f.state.cloud = null;
  const r = await f.make();
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error, 'object_missing');
});
test('service status reads aggregates without locking, creating, identifying users or opening credentials', async (t) => {
  const f = await setup(t);
  const files = await readdir(f.config.stateDir);
  const status = await inspectState(f.config, Date.now() + 35 * 86400000);
  assert.equal(status.integrity, true);
  assert.equal(status.writerLock, false);
  assert.equal(status.sessions.expired, 1);
  assert.deepEqual(status.issues, ['all_sessions_expired']);
  assert.ok(!/test-enrollment-key|synthetic-only|userId|[a-f0-9]{64}/.test(JSON.stringify(status)));
  assert.deepEqual(await readdir(f.config.stateDir), files);
  const missing = path.join(f.config.stateDir, 'absent');
  await inspectState({ ...f.config, stateDir: missing });
  await assert.rejects(stat(missing), { code: 'ENOENT' });
});
for (const missing of ['key-encryption-key', 'manifest.sqlite'])
  test('incomplete restore preserves the remaining file and does not replace ' + missing, async (t) => {
    const f = await setup(t);
    const file = path.join(f.config.stateDir, missing);
    await rename(file, file + '.backup');
    await assert.rejects(f.start(), /incomplete_state/);
    await assert.rejects(stat(file), { code: 'ENOENT' });
    assert.ok((await stat(file + '.backup')).size > 0);
  });
test('wrong database encryption key aborts startup without modifying the database', async (t) => {
  const f = await setup(t);
  const file = path.join(f.config.stateDir, 'manifest.sqlite');
  const before = await readFile(file);
  await writeFile(path.join(f.config.stateDir, 'key-encryption-key'), Buffer.alloc(32));
  await assert.rejects(f.start(), /state_key_mismatch/);
  assert.deepEqual(await readFile(file), before);
});
test('unrelated directory permissions and a replacement writer lock are never changed', async (t) => {
  const f = await setup(t);
  await chmod(f.config.stateDir, 0o755);
  await assert.rejects(f.start(), /unsafe_state_directory/);
  assert.equal((await stat(f.config.stateDir)).mode & 0o777, 0o755);
  await chmod(f.config.stateDir, 0o700);
  const store = await Store.open(f.config);
  const lock = path.join(f.config.stateDir, 'writer.lock');
  await rename(lock, lock + '.old');
  await writeFile(lock, 'other writer');
  await assert.rejects(store.close(), /writer_lock_changed/);
  assert.equal(await readFile(lock, 'utf8'), 'other writer');
});
test('official traffic honors Backoff on success and Retry-After on throttling', async () => {
  let now = 0,
    calls = 0;
  const auth = new ZoteroAuthority(
    { groups: ['123'] },
    {
      now: () => now,
      fetch: async () => {
        calls++;
        return calls === 1
          ? Response.json({ ok: true }, { headers: { Backoff: '12' } })
          : new Response('', { status: 429, headers: { 'Retry-After': '90' } });
      },
    },
  );
  await auth.json('synthetic', '/keys/current');
  await assert.rejects(auth.json('synthetic', '/keys/current'), (e) => e.retryAfter === 12);
  assert.equal(calls, 1);
  now = 12000;
  await assert.rejects(auth.json('synthetic', '/keys/current'), (e) => e.retryAfter === 90);
  now += 89999;
  await assert.rejects(auth.json('synthetic', '/keys/current'), (e) => e.retryAfter === 1);
  assert.equal(calls, 2);
});
test('OpenList publication performs one full readback and rejects a corrupted response', async (t) => {
  const f = await setup(t);
  let pulls = 0,
    put = false;
  f.deps.backend = new OpenListBackend(f.config, 'test-token', {
    fetch: async (url) => {
      const p = new URL(url).pathname;
      if (p.startsWith('/p/')) {
        pulls++;
        return new Response(Buffer.from('%PDF-corrupt'));
      }
      if (p.endsWith('/get'))
        return Response.json(put ? { code: 200, data: { sign: 'test' } } : { code: 500 });
      if (p.endsWith('/list')) return Response.json({ code: 200, data: { total: 0, content: [] } });
      if (p.endsWith('/put')) put = true;
      return Response.json({ code: 200, data: null });
    },
  });
  const s = await f.start();
  assert.equal((await f.make('PUT')).status, 503);
  assert.equal(pulls, 1);
  assert.equal(s.store.manifest('123/ABCDEFGH'), null);
});

import { backupState, restoreState } from '../backup.mjs';
test('verified restore in a new directory preserves object references, invalidates sessions and rotates epoch', async (t) => {
  const f = await setup(t);
  const s = await f.start();
  const epoch = s.store.db.prepare("SELECT value FROM meta WHERE name='epoch'").get().value;
  s.store.db.prepare('INSERT INTO account_grants(site,group_id,sponsor,recipient,revision,role,privileged,contact,approved_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(randomUUID(),'123',randomUUID(),'8',randomUUID(),'member',0,s.store.seal('fixture'),Date.now());
  const response = await f.make('PUT');
  const original = await response.json();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'paperbridge-backup-'));
  const copy = path.join(dir, 'archive'),
    restored = path.join(dir, 'restored');
  await assert.rejects(backupState(f.config, copy), /writer_locked/);
  await f.stop();
  await writeFile(path.join(f.stage, 'retained.pdf'), pdf, { mode: 0o600 });
  const backup = await backupState(f.config, copy);
  assert.equal(backup.files, 3);
  const result = await restoreState(f.config, copy, restored);
  assert.equal(result.manifests, 1);
  const restoredConfig = { ...f.config, stateDir: restored };
  const restoredStore = await Store.open(restoredConfig, { create: false });
  try {
    assert.notEqual(restoredStore.db.prepare("SELECT value FROM meta WHERE name='epoch'").get().value, epoch);
    assert.equal(restoredStore.db.prepare('SELECT count(*) n FROM account_grants').get().n,0);
    assert.deepEqual(restoredStore.manifest('123/ABCDEFGH').manifest, original);
    assert.throws(() => restoredStore.session(f.first.token), /needs_auth/);
    assert.deepEqual(await readFile(path.join(restored, 'staging/retained.pdf')), pdf);
  } finally {
    await restoredStore.close();
  }
  await assert.rejects(restoreState(f.config, copy, restored), /new_destination_required/);
  await assert.rejects(backupState(f.config, copy), /new_destination_required/);
  const live = await f.start();
  assert.equal(live.store.session(f.first.token).userId, '7');
  assert.equal((await f.make()).status, 200);
});
test('a corrupt backup cannot become a usable new deployment or replace current state', async (t) => {
  const f = await setup(t);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'paperbridge-invalid-'));
  const copy = path.join(dir, 'archive'),
    dest = path.join(dir, 'restore');
  await backupState(f.config, copy);
  await writeFile(path.join(copy, 'key-encryption-key'), Buffer.alloc(32));
  await assert.rejects(restoreState(f.config, copy, dest), /backup_checksum_mismatch/);
  await assert.rejects(Store.open({ ...f.config, stateDir: dest }), /restore_incomplete/);
  assert.ok((await inspectState({ ...f.config, stateDir: dest })).issues.includes('restore_incomplete'));
  await f.start();
  assert.equal((await f.make('PUT')).status, 200);
});
test('a misbound database object is detected before a provider read, even if SQLite is healthy', async (t) => {
  const f = await setup(t);
  const s = await f.start();
  await f.make('PUT');
  const reads = f.state.reads;
  s.store.db.exec("UPDATE manifests SET object=replace(object,'/123/','/456/')");
  const r = await f.make();
  assert.equal(r.status, 500);
  assert.equal(f.state.reads, reads);
  const status = await inspectState(f.config);
  assert.equal(status.integrity, true);
  assert.equal(status.references.invalidManifests, 1);
  assert.ok(status.issues.includes('invalid_database_references'));
});

test('failed admission creates no durable operation and cannot poison a legitimate retry', async (t) => {
  const f = await setup(t);
  const server = await f.start();
  const old = path.join(f.stage, 'preserved.pdf');
  await writeFile(old, pdf, { mode: 0o600 });
  assert.equal((await f.make('PUT')).status, 507);
  assert.equal(server.store.operation(f.op), undefined);
  await rename(old, path.join(f.config.stateDir, 'preserved.pdf'));
  assert.equal((await f.make('PUT', undefined, Buffer.alloc(pdf.length))).status, 422);
  assert.equal(server.store.operation(f.op), undefined);
  assert.deepEqual(await readdir(f.stage), []);
  assert.equal((await f.make('PUT')).status, 200);
  const data = Buffer.from('%PDF-a new candidate');
  const response = await fetch(f.url() + '/v1/groups/123/items/ABCDEFGH', {
    method: 'PUT',
    body: data,
    headers: {
      Authorization: 'Bearer ' + f.first.token,
      'x-content-sha256': sha(data),
      'x-operation-id': randomUUID(),
      'content-type': 'application/pdf',
    },
  });
  assert.equal(response.status, 409);
  assert.equal(server.store.operations().length, 1);
  assert.equal(f.state.puts, 1);
});
test(
  'aborted read keeps service writer lock until the provider call drains',
  { timeout: 5000 },
  async (t) => {
    const f = await setup(t);
    const s = await f.start();
    await f.make('PUT');
    const gate = Promise.withResolvers(),
      started = Promise.withResolvers();
    f.state.onRead = () => {
      started.resolve();
      return gate.promise;
    };
    const controller = new AbortController();
    const req = fetch(f.url() + '/v1/groups/123/items/ABCDEFGH/content', {
      signal: controller.signal,
      headers: { Authorization: 'Bearer ' + f.first.token },
    });
    await started.promise;
    controller.abort();
    await assert.rejects(req, { name: 'AbortError' });
    const stopped = s.close();
    try {
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(s.store.closed, false);
      await assert.rejects(Store.open(f.config), /writer_locked/);
    } finally {
      gate.resolve();
      await stopped;
    }
    assert.equal(s.store.closed, true);
  },
);
test('bounded simultaneous reads return a retry hint and free both slots', { timeout: 5000 }, async (t) => {
  const f = await setup(t);
  await f.start();
  await f.make('PUT');
  const gate = Promise.withResolvers(),
    started = Promise.withResolvers();
  let pending = 0;
  f.state.onRead = () => {
    if (++pending === 2) started.resolve();
    return gate.promise;
  };
  const pair = Promise.all([f.make(), f.make()]);
  try {
    await started.promise;
    const r = await f.make();
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('retry-after'), '2');
    assert.equal(pending, 2);
  } finally {
    gate.resolve();
  }
  for (const response of await pair) assert.deepEqual(Buffer.from(await response.arrayBuffer()), pdf);
  assert.equal((await f.make()).status, 200);
});
test('missing official metadata fails closed before staging or writing a file', async (t) => {
  const f = await setup(t);
  const s = await f.start();
  f.deps.authority.inspect = async () => ({ userId: '7', write: true });
  const r = await f.make('PUT');
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error, 'invalid_metadata');
  assert.equal(s.store.operations().length, 0);
  assert.equal(f.state.puts, 0);
});

test('an enrollment output error cannot leave an active unclaimed session', async (t) => {
  const f = await setup(t);
  let failedToken;
  await assert.rejects(
    enroll(f.config, 'another-synthetic-key', ['123'], { write: true }, f.deps, async (s) => {
      failedToken = s.token;
      throw Error('file exists');
    }),
    /file exists/,
  );
  const s = await f.start();
  assert.throws(() => s.store.session(failedToken), /needs_auth/);
  assert.equal(s.store.db.prepare('SELECT count(*) AS n FROM sessions').get().n, 1);
});
test('offline CLI revokes only the chosen session and leaves its manifests and other grants usable', async (t) => {
  const f = await setup(t);
  const second = await enroll(f.config, 'second-upstream-key', ['123'], { write: false }, f.deps);
  const c = path.join(f.config.stateDir, 'config.json'),
    s = path.join(f.config.stateDir, 'previous.json');
  await writeFile(c, JSON.stringify(f.config), { mode: 0o600 });
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const run = () =>
    spawnSync(process.execPath, [fileURLToPath(new URL('../cli.mjs', import.meta.url)), 'revoke', c, s], {
      encoding: 'utf8',
    });
  await f.start();
  assert.equal((await f.make('PUT')).status, 200);
  await writeFile(s, JSON.stringify(f.first), { mode: 0o600 });
  assert.equal(run().status, 1);
  await f.stop();
  await writeFile(s, JSON.stringify({ ...f.first, userId: '999' }));
  assert.equal(run().status, 1);
  await writeFile(s, JSON.stringify(f.first));
  const r = run();
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(r.stdout), { revoked: true });
  assert.ok(!r.stderr.includes(f.first.token));
  await assert.rejects(
    renew(f.config, f.first.token, 'renew-denied', async () => {}, f.deps),
    /needs_auth/,
  );
  await f.start();
  assert.equal((await f.make()).status, 401);
  assert.equal((await f.make('GET', second.token)).status, 200);
});
test(
  'one write grant and one reader can recover 50 immutable objects after a service restart and restore',
  { timeout: 45000 },
  async (t) => {
    const f = await setup(t);
    f.config.maxBytes = 1024;
    f.config.maxSpoolBytes = 1024;
    const objects = new Map();
    let puts = 0,
      reads = 0;
    f.deps.backend = {
      async ensure(object, data) {
        assert.ok(!objects.has(object));
        objects.set(object, data);
        puts++;
      },
      async read(object) {
        assert.ok(objects.has(object));
        reads++;
        return objects.get(object);
      },
    };
    const b = await enroll(f.config, 'another-upstream-key', ['123'], { write: false }, f.deps);
    const files = Array.from({ length: 50 }, (_, i) => ({
      id: 'A' + String(i).padStart(7, '0'),
      op: randomUUID(),
      data: Buffer.from('%PDF-1.7\n' + String(i).padStart(4, '0') + '\n' + 'x'.repeat(500)),
    }));
    function request(file, session, write = false) {
      const headers = { Authorization: 'Bearer ' + session.token };
      if (write)
        Object.assign(headers, {
          'X-Content-SHA256': sha(file.data),
          'X-Operation-ID': file.op,
          'Content-Type': 'application/pdf',
        });
      return fetch(f.url() + '/v1/groups/123/items/' + file.id + (write ? '' : '/content'), {
        headers,
        method: write ? 'PUT' : 'GET',
        body: write ? file.data : undefined,
      });
    }
    await f.start();
    for (let i = 0; i < 50; i += 5) {
      const group = files.slice(i, i + 5);
      const results = await Promise.all(group.map((file) => request(file, f.first, true)));
      for (const [n, r] of results.entries()) {
        assert.equal(r.status, 200);
        assert.equal((await r.json()).sha256, sha(group[n].data));
      }
    }
    assert.equal(puts, 50);
    assert.equal(reads, 50);
    assert.deepEqual(await readdir(f.stage), []);
    await f.stop();
    await f.start();
    for (const file of files) {
      assert.equal((await request(file, f.first, true)).status, 200);
      const r = await request(file, b);
      assert.equal(r.status, 200);
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), file.data);
    }
    assert.equal(puts, 50);
    assert.equal(reads, 100);
    await f.stop();
    const root = await mkdtemp(path.join(os.tmpdir(), 'pb-batch-'));
    const archive = path.join(root, 'offline'),
      dest = path.join(root, 'recovered');
    await backupState(f.config, archive);
    const recovered = await restoreState(f.config, archive, dest);
    assert.equal(recovered.manifests, 50);
    assert.equal(recovered.operations, 50);
    f.config.stateDir = dest;
    let renewed;
    await renew(
      f.config,
      b.token,
      'fresh-reader-key',
      async (next) => {
        renewed = next;
      },
      f.deps,
    );
    await f.start();
    assert.equal((await request(files[0], b)).status, 401);
    assert.equal((await request(files[0], f.first, true)).status, 401);
    for (const file of files) {
      const r = await request(file, renewed);
      assert.equal(r.status, 200);
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), file.data);
    }
    assert.equal(puts, 50);
    assert.equal(reads, 150);
    const status = await inspectState(f.config);
    assert.deepEqual(status.operations, { committed: 50 });
    assert.equal(status.staging.bytes, 0);
    assert.deepEqual(status.references, { invalidManifests: 0, invalidOperations: 0 });
    t.diagnostic(
      '50 distinct objects, 50 idempotent retries, 100 peer reads, 50 cloud writes, zero spool bytes retained.',
    );
  },
);
