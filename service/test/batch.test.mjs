import test from 'node:test';
import assert from 'node:assert/strict';
import { OpenListBackend } from '../openlist.mjs';
import { ZoteroAuthority } from '../zotero.mjs';

const object = '/paperbridge/test_batch/123/ABCDEFGH/00000000-0000-4000-8000-000000000001/op.bin';
const expected = { sizeBytes: 64 };

function mockDirectory(data, present = false) {
  const calls = [];
  const backend = new OpenListBackend(
    { storageNamespace: 'test_batch', openlistOrigin: 'http://127.0.0.1:5244' },
    'fixture',
    {
      fetch: async (url, options) => {
        const path = new URL(url).pathname.split('/').pop();
        calls.push(path);
        if (path === 'mkdir') return Response.json({ code: 200 });
        if (path === 'list') {
          const body = JSON.parse(options.body);
          assert.equal(body.refresh, true);
          assert.equal(body.path, object.slice(0, object.lastIndexOf('/')));
          return Response.json({ code: 200, data });
        }
        if (path === 'get' && present) return Response.json({ code: 200, data: { is_dir: false } });
        throw Error('unexpected request');
      },
    },
  );
  return { backend, calls };
}

for (const data of [{ content: [] }, { content: [], total: 1 }, { content: null, total: '0' }]) {
  test('new upload requires explicit complete listing ' + JSON.stringify(data), async () => {
    const { backend, calls } = mockDirectory(data);
    await assert.rejects(backend.putSnapshot(object, 'unused', expected, {}, true), /cloud_ambiguous/);
    assert.deepEqual(calls.slice(4), ['list']);
  });
}

test('a nonempty operation directory cannot trigger a second upload', async () => {
  const { backend, calls } = mockDirectory({ content: [{ name: 'op.bin' }], total: 1 }, true);
  await backend.putSnapshot(object, 'unused', expected, {}, true);
  await backend.putSnapshot(object, 'unused', expected, {}, false);
  assert.deepEqual(calls.filter((x) => x !== 'mkdir'), ['list', 'get', 'get']);
});

test('a revoked grant between listing and upload stops the write', async () => {
  const { backend, calls } = mockDirectory({ content: [], total: 0 });
  const context = { beforeNetwork() { if (calls.includes('list')) throw Error('revoked'); } };
  await assert.rejects(backend.putSnapshot(object, import.meta.filename, expected, context, true), /revoked/);
  assert.deepEqual(calls.slice(4), ['list']);
});

function authority() {
  const state = { peak: 0, active: 0, calls: 0, deny: false };
  const auth = new ZoteroAuthority({ groups: ['123'] }, {
    fetch: async (url) => {
      state.calls++;
      state.peak = Math.max(state.peak, ++state.active);
      await new Promise((resolve) => setImmediate(resolve));
      state.active--;
      const path = new URL(url).pathname;
      if (path === '/keys/current')
        return Response.json({ userID: 7, access: { groups: { 123: { library: true, write: !state.deny } } } });
      if (path === '/groups/123')
        return Response.json({ id: 123, data: {
          type: 'Private', owner: 7, libraryEditing: 'members', fileEditing: 'members',
        } });
      return Response.json({ key: 'ABCDEFGH', version: 2, data: {
        itemType: 'attachment', key: 'ABCDEFGH', linkMode: 'imported_file', contentType: 'image/png',
      } });
    },
  });
  const check = (write, ctx = {}) => auth.inspect('test-key', '123', 'ABCDEFGH', write, null, ctx);
  return { auth, state, check };
}

test('parallel checks stay fresh through metadata lookup and both write checks', async () => {
  const { state, check } = authority();
  await check(false);
  const m = await check(false, { includeMetadata: true });
  assert.equal(m.metadata.mimeType, 'image/png');
  assert.equal((await check(true, { includeMetadata: true })).write, true);
  state.deny = true;
  await assert.rejects(check(true, { includeMetadata: true }), /permission_denied/);
  assert.equal(state.peak, 3);
  assert.equal(state.calls, 12);
  assert.equal(state.active, 0);
});

test('two occupied upstream slots leave only two for file verification', async () => {
  const { auth, state, check } = authority();
  auth.inFlight = 2;
  assert.ok((await check(true, { includeMetadata: true })).write);
  assert.equal(state.peak, 2);
  assert.equal(auth.inFlight, 2);
});

test('a local denial before a concurrent lookup cannot authorize the file', async () => {
  const { state, check } = authority();
  let grants = 0;
  await assert.rejects(check(true, {
    includeMetadata: true,
    beforeNetwork() { if (++grants > 1) throw Error('withdrawn'); },
  }), /withdrawn/);
  assert.equal(state.calls, 1);
  assert.equal(state.active, 0);
});

test('fresh pack checks overlap only when slots are free and account for every lookup', async () => {
  const keys = ['ABCDEFGH', 'BOOK0002'];
  for (const occupied of [0, 1, 2, 3]) {
    let active = 0, peak = 0, calls = 0, denied = false;
    const auth = new ZoteroAuthority({ groups: ['123'] }, {
      fetch: async url => {
        calls++;
        peak = Math.max(peak, ++active);
        await new Promise(r => setImmediate(r));
        active--;
        const u = new URL(url);
        if (u.pathname === '/keys/current')
          return Response.json({ userID: 7, access: { groups: {123: {library: true, write: true}} } });
        if (u.pathname === '/groups/123')
          return Response.json({id: 123, data: {type: 'Private', owner: 7, members: denied ? [] : [8],
            libraryEditing: 'members', fileEditing: 'members'}});
        assert.equal(u.searchParams.get('itemKey'), keys.join(','));
        return Response.json(keys.map(key => ({key, version: 1,
          data: {key, itemType: 'attachment', contentType: 'text/html', linkMode: 'imported_file'}})));
      }
    });
    auth.inFlight = occupied;
    const run = ids => auth.inspect('key', '123', null, true, undefined,
      {fresh:true, issuer:'7', recipient:'8', packKeys:ids});
    await assert.rejects(run([keys[0],keys[0]]), /invalid_pack/);
    assert.equal(calls, 0);
    assert.equal((await run(keys)).packMetadata.size, 2);
    assert.equal(calls, 3);
    assert.equal(peak, Math.min(3, 4 - occupied));
    denied = true;
    await assert.rejects(run(keys), /permission_denied/);
    assert.equal(active, 0);
    assert.equal(auth.inFlight, occupied);
  }
});

test('shared pack directories never write through incomplete, malformed or colliding entries', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const target = '/paperbridge/test_batch/123/packs-' + id + '/' + id + '.bin';
  const entry = {name: id + '.bin', is_dir: false};
  const backend = new OpenListBackend({storageNamespace:'test_batch',openlistOrigin:'http://127.0.0.1:5244'}, 'fixture');
  let data;
  let queries = 0;
  backend.api = async (endpoint, body) => {
    if (endpoint === 'mkdir') return {code:200};
    assert.equal(endpoint,'list');
    queries++;
    assert.equal(body.refresh,true);
    assert.equal(body.path,target.slice(0,target.lastIndexOf('/')));
    return {code:200,data};
  };
  for (data of [{content:[], total:1}, {content:[{}],total:1}, {content:[entry,entry],total:2},
      {content:[{...entry,is_dir:true}],total:1}, {content:[{...entry,name:entry.name.toUpperCase()}],total:1}]) {
    await assert.rejects(backend.putSnapshot(target,'unused',expected,{},true), /cloud_ambiguous/);
  }
  data = {content:[entry],total:1};
  await backend.putSnapshot(target,'unused',expected,{},false);
  assert.equal(queries,6);
  for (const bad of [target.replace('packs-', 'bad-'),target.replace('.bin','.pdf'),target+'/extra',target+'?x'])
    assert.throws(()=>backend.validate(bad),/unsafe_cloud_path/);
});
