import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../store.mjs';
import { DatabaseSync } from 'node:sqlite';
import { deviceUsage, flushUsage } from '../usage.mjs';
import { serverProfile } from '../membership.mjs';
import { sha, fail, configCheck } from '../common.mjs';
import { startService } from '../service.mjs';
import { ZoteroAuthority } from '../zotero.mjs';

const pub = () => 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + randomBytes(32).toString('base64').slice(0, 43);
const secret = () => randomBytes(32).toString('hex');
async function fixture(t, backend = {}) {
  const config = {
    stateDir: await mkdtemp(path.join(tmpdir(), 'pb-approvals-')),
    storageNamespace: 'unit_test_ns',
    port: 0,
    groups: ['123'],
    memberPort: 31554,
    memberUser: 'testforward',
    openlistOrigin: 'http://127.0.0.1:8106',
    autoRenewSponsor: '7',
    membership: {
      siteId: randomUUID(),
      groupId: '123',
      origin: 'https://join.example.org',
      hostKey: pub(),
      adminDevice: randomUUID(),
      host: '8.8.4.4',
      sshPort: 22,
    },
  };
  const s = await Store.open(config);
  const sponsor = s.addSession('unit_grant', ['123'], true, '7'),
    owner = s.renewalTarget(sponsor.token).owner;
  const admin = secret();
  function device(id, user, token) {
    s.db
      .prepare('INSERT INTO invitations VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, sha(secret()), owner, '123', user, 1, 0, pub(), pub(), sha(token), 0);
  }
  device(config.membership.adminDevice, '7', admin);
  const sibling = secret();
  device(randomUUID(), '7', sibling);
  const state = { owner: 7, admins: [], members: [8, 9, 10, 11, 12], editing: 'members' };
  await s.close();
  const authority = new ZoteroAuthority(config, {
    fetch: async (url) =>
      Response.json(
        new URL(url).pathname === '/keys/current'
          ? { userID: 7, access: { groups: { 123: { library: true, write: true } } } }
          : {
              id: 123,
              data: {
                id: 123,
                owner: state.owner,
                members: state.members,
                admins: state.admins,
                type: 'Private',
                libraryEditing: state.editing,
                fileEditing: state.editing,
              },
            },
      ),
  });
  const run = () => startService(config, { authority, backend });
  const running = await run();
  let current = running;
  t.after(async () => {
    await current.close();
    await rm(config.stateDir, { recursive: true, force: true });
  });
  const http = async (route, token, data, expected = 200, headers = {}) => {
    const result = await fetch('http://127.0.0.1:' + current.port + '/v1/' + route, {
      method: data ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...headers },
      body: data ? JSON.stringify(data) : undefined,
    });
    const json = await result.json();
    assert.equal(result.status, expected, route + ' ' + JSON.stringify(json));
    return json;
  };
  const manage = (token, payload, status) => http('manage', token, payload, status);
  function client(userId = '8', requested = 'member') {
    const token = secret(),
      receipt = secret(),
      requestId = randomUUID(),
      device = pub(),
      siteId = config.membership.siteId,
      groupId = '123';
    const input = {
      requestId,
      siteId,
      groupId,
      userId,
      name: '王 三',
      email: 'member@example.org',
      requested,
      device,
      bearerHash: sha(token),
    };
    const apply = (expect, extra = {}) => http('apply', receipt, { ...input, ...extra }, expect);
    const status = (action = 'status', expect = 200, credential = receipt) =>
      http('receipt', credential, { requestId, siteId, groupId, action }, expect);
    const code = sha([siteId, groupId, userId, requestId, requested, device, input.bearerHash].join('\n'))
      .slice(0, 10)
      .toUpperCase();
    const decide = (action = 'approve', expect = 200, reviewer = admin, extra = {}) =>
      manage(
        reviewer,
        {
          action,
          id: requestId,
          ...(action === 'approve' ? { role: requested, code } : {}),
          ...extra,
        },
        expect,
      );
    return { token, receipt, requestId, input, apply, status, code, decide };
  }
  return {
    authority,
    client,
    admin,
    config,
    state,
    db: running.store.db,
    port: running.port,
    manage,
    http,
    sponsor,
    sibling,
    restart: async () => {
      await current.close();
      current = await run();
    },
  };
}

test('generic file has no credentials and never conveys privileges', async (t) => {
  const f = await fixture(t);
  const profile = serverProfile(f.config);
  assert.deepEqual(Object.keys(profile).sort(), [
    'groupId',
    'hostKey',
    'kind',
    'mode',
    'origin',
    'siteId',
    'storageNamespace',
  ]);
  for (const origin of [
    'http://example.org',
    'https://localhost',
    'https://a.org/../v1',
    'https://u:p@a.org',
    'https://a.org?x=1',
  ])
    assert.throws(() => configCheck({ ...f.config, membership: { ...f.config.membership, origin } }));
  for (const who of [f.sibling, f.sponsor.token]) {
    await f.manage(who, { action: 'list' }, 403);
  }
  const meta = (await f.http('session', f.admin)).membership;
  assert.equal(meta.role, 'owner');
  assert.equal(meta.pending, 0);
  const c = f.client();
  await c.apply(400, { role: 'owner' });
  await c.apply(400, { requested: 'owner' });
  await c.apply(400, { email: 'bad' });
  await c.apply(403, { groupId: '456' });
  await c.apply(403, { siteId: randomUUID() });
  await c.apply(403, { userId: '99' });
  await f.http('apply', c.receipt, c.input, 403, { Origin: 'https://untrusted.invalid' });
  await f.http('manage', c.token, { action: 'list' }, 401);
});
test('request, stable acknowledgement, encrypted contact, independent receipt and restart', async (t) => {
  const f = await fixture(t),
    c = f.client();
  const first = await c.apply();
  assert.equal(first.status, 'pending');
  assert.deepEqual(await c.apply(), first);
  assert.equal((await f.http('session', f.admin)).membership.pending, 1);
  assert(!f.db.prepare('SELECT contact FROM applications').get().contact.includes(c.input.email));
  await c.status('status', 404, secret());
  await f.http('session', c.token, undefined, 401);
  const list = await f.manage(f.admin, { action: 'list' });
  assert.equal(list.items[0].name, '王 三');
  assert.equal(list.items[0].email, c.input.email);
  for (const s of [c.receipt, c.token, c.code, c.input.device]) assert(!JSON.stringify(list).includes(s));
  await c.decide('approve', 400, f.admin, { code: 'bad-code' });
  await c.decide('approve', 403, f.admin, { role: 'admin' });
  await c.decide();
  await c.decide('approve', 409);
  assert.equal((await f.http('session', f.admin)).membership.pending, 0);
  assert.equal((await c.status()).role, 'member');
  assert.equal((await f.http('session', c.token)).groups[0].write, true);
  await f.manage(c.token, { action: 'list' }, 403);
  await f.restart();
  assert.equal((await c.status()).status, 'approved');
  assert.equal((await f.http('session', c.token)).membership.role, 'member');
  await c.decide('revoke');
  assert.equal((await c.status()).status, 'revoked');
  await f.http('session', c.token, undefined, 401);
});
test('owner can delegate review but only owner grants admin; readonly cannot publish', async (t) => {
  const f = await fixture(t),
    admin = f.client('8', 'admin'),
    another = f.client('9', 'admin'),
    normal = f.client('10'),
    self = f.client('8'),
    reader = f.client('11', 'reader');
  for (const c of [admin, another, normal, self, reader]) await c.apply();
  await admin.decide();
  assert.equal((await f.http('session', admin.token)).membership.role, 'admin');
  await f.manage(admin.token, { action: 'profile' }, 403);
  const visible = (await f.manage(admin.token, { action: 'list' })).items;
  assert(visible.some((r) => r.id === normal.requestId));
  assert(!visible.some((r) => r.id === another.requestId));
  await another.decide('approve', 403, admin.token);
  await self.decide('approve', 403, admin.token);
  await normal.decide('approve', 200, admin.token, { role: 'reader' });
  await reader.decide('approve', 403, admin.token, { role: 'member' });
  await reader.decide('reject', 200, admin.token);
  assert.equal((await reader.status()).status, 'rejected');
  assert.equal((await f.http('session', normal.token)).groups[0].write, false);
  await f.manage(normal.token, { action: 'list' }, 403);
  await admin.decide('revoke');
  await f.manage(admin.token, { action: 'list' }, 401);
});
test('expired and cancelled requests cannot be revived or approved', async (t) => {
  const f = await fixture(t),
    c = f.client(),
    e = f.client('9');
  await c.apply();
  await e.apply();
  assert.equal((await c.status('cancel')).status, 'cancelled');
  await c.decide('approve', 409);
  f.db
    .prepare('UPDATE applications SET created=? WHERE request_id=?')
    .run(Date.now() - 8 * 86400000, e.requestId);
  assert.equal((await e.status()).status, 'expired');
  await e.decide('approve', 409);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM applications WHERE contact<>''").get().n, 0);
});
test('live member, editor and reviewer permissions are checked again, even during approval', async (t) => {
  const f = await fixture(t),
    c = f.client();
  await c.apply();
  f.state.members = [];
  await c.decide('approve', 403);
  f.state.members = [8];
  f.state.editing = 'admins';
  await c.decide('approve', 403);
  f.state.editing = 'members';
  const inspect = f.authority.inspect.bind(f.authority);
  f.authority.inspect = async (...args) => {
    const result = await inspect(...args);
    if (args[5]?.recipient === '8')
      f.db.prepare('UPDATE invitations SET revoked=1 WHERE id=?').run(f.config.membership.adminDevice);
    return result;
  };
  await c.decide('approve', 401);
  assert.equal((await c.status()).status, 'pending');
  await f.http('session', c.token, undefined, 401);
});
test('one reviewer wins concurrent decisions, no self-approval', async (t) => {
  const f = await fixture(t),
    c = f.client(),
    mine = f.client('7');
  await mine.apply();
  await mine.decide('approve', 403);
  await c.apply();
  const results = await Promise.allSettled([c.decide(), c.decide()]);
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM invitations WHERE id=?').get(c.requestId).n, 1);
});

test('bounded public receipt rate leaves other sources and device management usable', async (t) => {
  const f = await fixture(t),
    c = f.client();
  await c.apply();
  const query = { siteId: c.input.siteId, groupId: '123', requestId: c.requestId, action: 'status' };
  const check = (source, status) =>
    f.http('receipt', c.receipt, query, status, { 'X-PaperBridge-Source': source });
  await check('untrusted', 400);
  let fixed = Date.now();
  t.mock.method(Date, 'now', () => fixed);
  for (let n = 0; n < 30; n++) await check('192.0.2.1', 200);
  await check('192.0.2.1', 429);
  await check('192.0.2.2', 200);
  await f.manage(f.admin, { action: 'list' });
  fixed += 2000;
  await check('192.0.2.1', 200);
});
test('policy is scoped, opt-in, revision checked, persistent, and cannot expand the service cap', async (t) => {
  const f = await fixture(t);
  const device = f.client(),
    manager = f.client('9', 'admin');
  for (const c of [device, manager]) {
    await c.apply();
    await c.decide();
  }
  const session = async (token) => (await f.http('session', token)).membership.policy;
  const start = await session(f.admin);
  assert.equal(start.mode, 'manual');
  const update = { action: 'policy', mode: 'all', revision: start.revision, retry: true, maxBytes: 10485760 };
  await f.manage(device.token, update, 403);
  await f.manage(f.sibling, update, 403);
  for (const patch of [
    { mode: 'force' },
    { retry: 0 },
    { maxBytes: 104857601 },
    { maxBytes: 512 },
    { extra: 1 },
    { groupId: '123' },
  ])
    await f.manage(f.admin, { ...update, ...patch }, 400);
  const live = await f.manage(f.admin, update);
  assert.equal(live.mode, 'all');
  assert.deepEqual(await session(device.token), live);
  assert.deepEqual((await f.manage(manager.token, { action: 'list' })).policy, live);
  await f.manage(manager.token, { ...update, mode: 'manual' }, 409);
  const reduced = await f.manage(manager.token, {
    ...update,
    revision: live.revision,
    maxBytes: 1048576,
    retry: false,
  });
  assert.equal(live.generation, reduced.generation);
  assert.notEqual(live.revision, reduced.revision);
  await f.restart();
  assert.deepEqual(await session(f.admin), reduced);
  f.state.editing = 'admins';
  await f.manage(manager.token, { ...update, revision: reduced.revision }, 403);
  const stopped = await f.manage(f.admin, { ...update, revision: reduced.revision, mode: 'manual' });
  const resumed = await f.manage(f.admin, { ...update, revision: stopped.revision });
  assert.notEqual(resumed.generation, live.generation);
  assert.equal(resumed.retry, true);
});
test('policy denies stale automatic requests, oversized manual requests and unexpected formats', async (t) => {
  const f = await fixture(t);
  const { authorizePolicy } = await import('../policy.mjs');
  const session = { issuer: '7' };
  const update = { action: 'policy', mode: 'pdf', maxBytes: 1048576, retry: true, revision: 'initial' };
  const p = await f.manage(f.admin, update);
  const admit = (gen, mimeType = 'application/pdf', size = 10) =>
    authorizePolicy(f.db, f.config, session, '123', { mimeType, size }, gen);
  admit(p.generation);
  admit(undefined, 'image/png');
  assert.throws(() => admit(p.generation, 'image/png'), /policy_changed/);
  assert.throws(() => admit(undefined, 'image/png', 1048577), /policy_size/);
  assert.throws(() => admit(randomUUID()), /policy_changed/);
  await f.manage(f.admin, { ...update, revision: p.revision, mode: 'manual' });
  assert.throws(() => admit(p.generation), /policy_changed/);
  admit(undefined);
});
test('switching off during readback blocks commit, stale and queued PUTs while manual remains available', async (t) => {
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const objects = new Map();
  const f = await fixture(t, {
    async ensure(key, bytes) {
      objects.set(key, bytes);
    },
    async read(key) {
      entered.resolve();
      await release.promise;
      return objects.get(key);
    },
  });
  const actor = f.client();
  await actor.apply();
  await actor.decide();
  const old = f.authority.inspect.bind(f.authority);
  f.authority.inspect = async (k, g, i, w, parent, context) => {
    if (!i) return old(k, g, i, w, parent, context);
    return {
      userId: '8',
      write: true,
      metadata: { key: i, version: 1, parentItemKey: null, hasOfficialFile: false },
    };
  };
  const toggle = { action: 'policy', mode: 'all', maxBytes: 1048576, retry: true, revision: 'initial' };
  const policy = await f.manage(f.admin, toggle);
  const put = async (key, generation, bytes = Buffer.from('%PDF-1.7\nfixture\n%%EOF')) => {
    const headers = {
      Authorization: 'Bearer ' + actor.token,
      'X-Content-SHA256': sha(bytes),
      'X-Operation-ID': randomUUID(),
      'Content-Type': 'application/pdf',
    };
    if (generation) headers['X-PaperBridge-Auto'] = generation;
    const r = await fetch('http://127.0.0.1:' + f.port + '/v1/groups/123/items/' + key, {
      method: 'PUT',
      headers,
      body: bytes,
    });
    const data = await r.json();
    return { code: r.status, result: data.error || data.status };
  };
  const first = put('TEST1234', policy.generation);
  await Promise.race([
    entered.promise,
    first.then(() => {
      throw Error('no remote readback');
    }),
  ]);
  const queued = put('TEST1235', policy.generation);
  try {
    await f.manage(f.admin, { ...toggle, revision: policy.revision, mode: 'manual' });
  } finally {
    release.resolve();
  }
  const denied = { code: 409, result: 'policy_changed' };
  assert.deepEqual(await first, denied);
  assert.deepEqual(await queued, denied);
  assert.deepEqual(await put('TEST1236', policy.generation), denied);
  assert.equal(objects.size, 1);
  assert.equal(f.db.prepare('select count(*) as n from manifests').get().n, 0);
  assert.deepEqual(await put('TEST1237', null, Buffer.alloc(1048577)), { code: 413, result: 'policy_size' });
  assert.deepEqual(await put('TEST1238', null), { code: 200, result: 'ready' });
});

const statsHeaders = {'X-PaperBridge-Stats':'1'};
test('busy download statistics retry once per event, preserve newer activity and respect revocation',async t=>{
  const f=await fixture(t);
  const a=f.client();
  await a.apply(); await a.decide();
  const usage=deviceUsage(f.db,f.config,{owner:a.requestId,issuer:'7',userId:'8',groups:['123']});
  const snapshot=()=>f.db.prepare('SELECT * FROM device_usage WHERE device_id=?').get(a.requestId);
  const other=new DatabaseSync(path.join(f.config.stateDir,'manifest.sqlite'));
  t.after(()=>other.close());
  usage.connected();
  other.exec('BEGIN IMMEDIATE');
  try {
    for(let i=0;i<8;i++)usage.downloaded(5042420);
    assert.equal(snapshot().downloads,0);
  } finally { other.exec('ROLLBACK'); }
  usage.failed('up',{status:403});
  await flushUsage(f.db);
  assert.equal(snapshot().downloads,8);
  assert.equal(snapshot().down_bytes,8*5042420);
  assert.equal(snapshot().direction,'up');
  assert.equal(snapshot().result,'permission');
  other.exec('BEGIN IMMEDIATE');
  try {usage.downloaded(15)} finally {other.exec('ROLLBACK')}
  f.db.prepare('UPDATE invitations SET revoked=1 WHERE id=?').run(a.requestId);
  await flushUsage(f.db);
  assert.equal(snapshot(),undefined);
});

test('coverage is a current device aggregate and never a download log',async t=>{
  const f=await fixture(t);
  const a=f.client();
  await a.apply(); await a.decide();
  const read=async()=> (await f.http('manage',f.admin,{action:'list'},200,statsHeaders)).items[0].usage;
  const changes=(token,cursor,value)=>f.http('groups/123/changes?since='+cursor,token,undefined,200,
    {'X-PaperBridge-Coverage':value});
  const {cursor}=await changes(a.token,'0','1/3/1');
  assert.equal((await read()).coverage,null);
  for (const v of ['3/2/1','1/4/2','0.5/1','5/8/DOC00001','01/8','-1/8','2/12345678'])
    await changes(a.token,cursor,v);
  assert.equal((await read()).coverage,null);
  await changes(a.token,cursor,'3/8/2');
  const r=await read();
  assert.equal(r.coverage.present,3);
  assert.equal(r.coverage.total,8);
  assert.equal(r.coverage.received,2);
  assert.equal(r.downloads,0);
  await changes(a.token,cursor,'2/8/1');
  assert.equal((await read()).coverage.present,2);
  assert.deepEqual(f.db.prepare('PRAGMA table_info(device_coverage)').all().map(x=>x.name),
    ['device_id','present','total','reported','received']);
  await f.http('manage',a.token,{action:'list'},403,statsHeaders);
  await a.decide('revoke');
  assert.equal(f.db.prepare('SELECT count(*) n FROM device_coverage').get().n,0);
  await f.http('groups/123/uploads?before=0',a.token,undefined,401);
});
test('device summaries are scoped to approved rows, web contacts and tokens never enter counters',async t=>{
  const f=await fixture(t);
  const a=f.client(), manager=f.client('9','admin'), pending=f.client('10');
  for(const d of [a,manager,pending]) await d.apply();
  for(const d of [a,manager]) await d.decide();
  const view=(token=f.admin,status=200)=>f.http('manage',token,{action:'list'},status,statsHeaders);
  const user=(v)=>v.items.find(row=>row.id===a.requestId);
  assert.equal(user(await view()).usage,null);
  await view(a.token,403);
  const session=await f.http('session',a.token);
  assert.equal(session.deviceStats,1);
  assert(!session.stats && !session.usage);
  const root=await view(), sub=await view(manager.token);
  assert.equal(root.legacy.length,1);
  assert.equal(root.legacy[0].role,'member');
  assert.equal(sub.legacy.length,0);
  assert('ownerUsage' in root);
  assert(!('ownerUsage' in sub));
  assert(!('ownerUsage' in await f.manage(f.admin,{action:'list'})));
  assert(!sub.items.some(r=>r.id===manager.requestId));
  assert(!('usage' in root.items.find(d=>d.id===pending.requestId)));
  assert(user(sub).usage.seen>0 && !user(sub).usage.checked);
  assert.equal(user(root).usage.downloads,0);
  const legacy=await f.manage(f.admin,{action:'list'});
  assert(!legacy.stats && !legacy.legacy && !('usage' in user(legacy)));
  const raw=JSON.stringify(f.db.prepare('SELECT * FROM device_usage').all());
  for(const s of [a.token,a.input.email,a.input.device,a.receipt,a.input.name,a.input.bearerHash])
    assert(!raw.includes(s));
  await a.decide('revoke');
  assert(!user(await view()));
  assert(!f.db.prepare('SELECT 1 FROM device_usage WHERE device_id=?').get(a.requestId));
  await f.http('session',a.token,undefined,401);
});

test('cursor progress uses confirmed requests and group counts, not a sent page or a global sequence',async t=>{
  const f=await fixture(t), a=f.client();
  await a.apply();await a.decide();
  const grant=f.authority.inspect.bind(f.authority);
  f.authority.inspect=async (...args)=>({...await grant(...args.slice(0,5),{...args[5],batch:[]}),visible:new Set()});
  const changes=since=>f.http('groups/123/changes?since='+since,a.token);
  const summary=async()=> (await f.http('manage',f.admin,{action:'list'},200,statsHeaders)).items[0].usage;
  const page=await changes('0');
  assert.equal((await summary()).indexed,0);
  const insert=f.db.prepare('INSERT INTO publications(group_id,identity) VALUES (?,?)');
  insert.run('456','456/DOC00001');
  insert.run('123','123/DOC00002');
  await changes(page.cursor.split('.')[0]+'.2');
  assert.equal((await summary()).indexed,1);
  await changes(page.cursor.split('.')[0]+'.999999');
  assert.equal((await summary()).indexed,1);
  await changes('0');
  assert.equal((await summary()).indexed,0);
  assert.equal((await summary()).lastAt,null);
});

test('single publication is counted exactly once; failed and successful downloads stay separate',async t=>{
  const data=Buffer.from('%PDF-1.7\nprivate\n%%EOF');
  const f=await fixture(t,{async ensure(){},async read(){return data;}});
  const a=f.client();
  await a.apply();await a.decide();
  const old=f.authority.inspect.bind(f.authority);
  f.authority.inspect=async(...args)=>args[2]?{
    userId:'8',write:true,metadata:{key:args[2],version:1,parentItemKey:null,hasOfficialFile:false},
  }:old(...args);
  const call=(method,op=randomUUID())=>fetch('http://127.0.0.1:'+f.port+'/v1/groups/123/items/TEST1234'+(method==='GET'?'/content':''),{
    method,headers:{Authorization:'Bearer '+a.token,'X-Operation-ID':op,
      'X-Content-SHA256':sha(data),'Content-Type':'application/pdf'},body:method==='GET'?undefined:data});
  const see=()=>f.db.prepare('SELECT * FROM device_usage WHERE device_id=?').get(a.requestId);
  const op=randomUUID();
  assert.equal((await call('GET')).status,404);
  assert.equal(see().result,'missing');
  assert.equal(see().downloads,0);
  for (const id of [op,op,randomUUID()]) assert.equal((await call('PUT',id)).status,200);
  assert.equal(see().uploads,1);
  assert.equal(see().up_bytes,data.length);
  assert.equal(see().result,'unchanged');
  assert.deepEqual(Buffer.from(await (await call('GET')).arrayBuffer()),data);
  assert.equal(see().downloads,1);
  assert.equal(see().down_bytes,data.length);
  assert.equal(see().result,'ok');
  assert.equal(see().direction,'down');
  assert(!JSON.stringify(see()).includes('TEST1234'));
  await f.restart();
  const summary=(await f.http('manage',f.admin,{action:'list'},200,statsHeaders)).items[0].usage;
  assert.equal(summary.uploads,1);
  assert.equal(summary.downloads,1);
});


test('a disconnected reader cannot count a completed download or recreate revoked statistics',async t=>{
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  const data=Buffer.from('%PDF-1.7\nstream\n%%EOF');
  let reading=false;
  const f=await fixture(t,{async ensure(){},async read(){
    if(reading){entered.resolve();await release.promise;}
    return data;
  }});
  const a=f.client();
  await a.apply();await a.decide();
  const old=f.authority.inspect.bind(f.authority);
  f.authority.inspect=async(...args)=>args[2]?{
    userId:'8',write:true,metadata:{key:args[2],version:1,parentItemKey:null,hasOfficialFile:false},
  }:old(...args);
  const url='http://127.0.0.1:'+f.port+'/v1/groups/123/items/TEST1234';
  const headers={Authorization:'Bearer '+a.token};
  const res=await fetch(url,{method:'PUT',headers:{...headers,
    'X-Content-SHA256':sha(data),'X-Operation-ID':randomUUID(),'Content-Type':'application/pdf'},body:data});
  assert.equal(res.status,200);
  const get=()=>f.db.prepare('SELECT * FROM device_usage WHERE device_id=?').get(a.requestId);
  const controller=new AbortController();
  reading=true;
  const download=fetch(url+'/content',{headers,signal:controller.signal});
  try {
    await Promise.race([entered.promise,download.then(()=>assert.fail('read not reached'))]);
    controller.abort();
    await assert.rejects(download,/abort/i);
    for(let i=0;i<100&&get()?.result!=='interrupted';i++)await new Promise(r=>setTimeout(r,10));
    assert.equal(get().result,'interrupted');
    assert.equal(get().downloads,0);
    await a.decide('revoke');
  } finally {release.resolve();}
  await new Promise(r=>setTimeout(r,20));
  assert.equal(get(),undefined);
});

const buildHeader = v => ({'X-PaperBridge-Version':v});
const release = (minimum='0.19.1',mode='required',revision='initial',graceHours=0) =>
  ({action:'clients',revision,mode,minimum,graceHours});
test('a minimum applies to device traffic only; old devices keep their binding and can upgrade',async t=>{
  const f=await fixture(t);
  const member=f.client(), admin=f.client('9','admin');
  for (const d of [member,admin]) {await d.apply();await d.decide();}
  const owner=buildHeader('0.19.3'), old=buildHeader('0.19.0'), current=buildHeader('0.19.1');
  const start=await f.http('session',member.token);
  assert.equal(start.clientPolicy.mode,'off');
  const before=await f.http('manage',f.admin,{action:'list'},200,{...statsHeaders,...owner});
  assert.equal(before.clientPolicies.revision,'initial');
  const role=start.membership.role;
  await f.http('manage',member.token,release(),403,owner);
  await f.http('manage',admin.token,release(),403,owner);
  await f.http('manage',f.sibling,release(),403,owner);
  await f.http('manage',f.sponsor.token,release(),403,owner);
  assert.deepEqual((await f.http('manage',admin.token,{action:'list'},200,{...statsHeaders,...owner})).clientPolicies.rules,[]);
  for (const p of [
    {minimum:'0.18.0'},{minimum:'0.19.4'},{minimum:'0.019.1'},{minimum:'1.0.0-rc.1'},
    {minimum:null},{minimum:1},{minimum:[]},{minimum:'0.19.12\n'},{mode:'release'},{graceHours:-1},
    {graceHours:3600},{graceHours:'24'},{mode:'off',graceHours:24},{mode:'warn',graceHours:72},
    {link:'https://untrusted.invalid/'},{siteId:f.config.membership.siteId},
  ]) await f.http('manage',f.admin,{...release(),...p},400,owner);
  await f.manage(f.admin,release(),400);
  const live=await f.http('manage',f.admin,release(),200,owner);
  assert.equal(live.rules.length,1);
  await f.http('manage',f.admin,release(),409,owner);
  await f.http('session',secret(),undefined,401);
  await f.http('session',f.sponsor.token);
  await f.http('session',f.sibling,undefined,426);
  await f.http('manage',admin.token,{action:'list'},426,old);
  for (const v of ['', '0.19.0','0.19.1+extra','00.20.0','20','0.19.2, 0.19.0','0.19.1.0', '0.19.100000']) {
    const r=await f.http('session',member.token,undefined,426,buildHeader(v));
    assert.deepEqual(r,{error:'update_required'});
  }
  for(const route of ['changes?since=0','uploads?before=0','items/FILE0001','items/FILE0001/content','items/FILE0001/metadata'])
    await f.http('groups/123/'+route,member.token,undefined,426,old);
  for(const route of ['packs','items/FILE0001']) {
    const r=await fetch('http://127.0.0.1:'+f.port+'/v1/groups/123/'+route,
      {method:'PUT',headers:{Authorization:'Bearer '+member.token},body:'unknown'});
    assert.equal(r.status,426);
    assert.equal(r.headers.get('X-PaperBridge-Minimum'),'0.19.1');
    assert.equal(r.headers.get('Retry-After'),'300');
    assert.equal((await r.json()).error,'update_required');
  }
  assert.equal(f.db.prepare('select count(*) n from operations').get().n,0);
  await f.http('session',member.token,undefined,426,old);
  const stats=await f.http('manage',f.admin,{action:'list'},200,{...owner,...statsHeaders});
  assert.equal(stats.items.find(d=>d.id===member.requestId).clientVersion,'0.19.0');
  assert.deepEqual(stats.policy,before.policy);
  assert.equal(f.db.prepare('select count(*) n from device_versions where device_id=?').get(member.requestId).n,1);
  await f.restart();
  await f.http('session',member.token,undefined,426);
  const resumed=await f.http('session',member.token,undefined,200,current);
  assert.equal(resumed.membership.role,role);
  assert.equal(resumed.membership.deviceId,member.requestId);
  await f.http('groups/123/changes?since=0',member.token,undefined,200,current);
  const optional=await f.http('manage',f.admin,release('0.19.2','off',live.revision),200,owner);
  assert.equal(optional.rules.length,1);
  await f.http('session',member.token,undefined,426,old);
  await f.http('session',member.token,undefined,200,current);
  const cleared=await f.http('manage',f.admin,release('0.19.1','off',optional.revision),200,owner);
  assert.equal(cleared.rules.length,0);
  assert.equal((await f.http('session',member.token)).membership.deviceId,member.requestId);
});
test('newer optional releases and scheduled floors coexist, server time decides admission',async t=>{
  const f=await fixture(t);
  const a=f.client();await a.apply();await a.decide();
  const admin=buildHeader('0.20.1');
  const set=payload=>f.http('manage',f.admin,payload,200,admin);
  const first=await set(release('0.19.2'));
  const scheduled=await set(release('0.19.10','required',first.revision,24));
  const recommended=await set(release('0.20.1','warn',scheduled.revision));
  assert.equal(recommended.rules.length,3);
  const read=(v,status=200)=>f.http('session',a.token,undefined,status,buildHeader(v));
  await read('0.19.1',426);
  assert.equal((await read('0.19.2')).clientPolicy.minimum,'0.19.10');
  assert.equal((await read('0.19.10')).clientPolicy.mode,'warn');
  assert.equal((await read('0.20.1')).clientPolicy.minimum,'0.19.2');
  const due=scheduled.rules[0].enforceAt;
  assert.equal(due-scheduled.rules[0].changedAt,86400000);
  const {clientPolicy,requireVersion}=await import('../client-policy.mjs');
  assert.equal(clientPolicy(f.db,f.config,'0.19.2',due-1).minimum,'0.19.10');
  const previous=Date.now;
  try {
    Date.now=()=>due-1;
    requireVersion(f.db,f.config,'0.19.2');
    Date.now=()=>due;
    assert.throws(()=>requireVersion(f.db,f.config,'0.19.2'),e=>e.status===426 && e.minimum==='0.19.10');
    requireVersion(f.db,f.config,'0.19.10');
  } finally {Date.now=previous;}
  const lowered=await set(release('0.19.10','off',recommended.revision));
  assert.equal(lowered.rules.length,2);
  await read('0.19.1',426);
  await read('0.19.2');
});
test('only live owner can change requirements; denied requests never grant, cancel remains available',async t=>{
  const f=await fixture(t);
  const pending=f.client(), approved=f.client('9'), fresh=f.client('10');
  await pending.apply();await approved.apply();await approved.decide();
  const header=buildHeader('0.19.1');
  const payload=release();
  f.state.owner=8;
  await f.http('manage',f.admin,payload,403,header);
  f.state.owner=7;
  await f.http('manage',f.admin,payload,200,header);
  await fresh.apply(426);
  await pending.status('status',426);
  assert.equal((await pending.status('cancel')).status,'cancelled');
  await approved.status('status',426);
  await approved.status('cancel',426);
  await approved.status('status',404,secret());
  assert.equal((await f.http('apply',fresh.receipt,fresh.input,200,header)).status,'pending');
  await f.http('session',approved.token,undefined,200,header);
  assert.equal(f.db.prepare('SELECT version FROM device_versions WHERE device_id=?').get(approved.requestId).version,'0.19.1');
  await f.http('manage',f.admin,{action:'revoke',id:approved.requestId},200,header);
  assert.equal(f.db.prepare('SELECT version FROM device_versions WHERE device_id=?').get(approved.requestId),undefined);
  await f.http('session',approved.token,undefined,401,header);
});
test('a newly required release stops a pending official check, not a cached approval',async t=>{
  const f=await fixture(t);
  const actor=f.client();await actor.apply();await actor.decide();
  const entered=Promise.withResolvers(),resume=Promise.withResolvers();
  const inspect=f.authority.inspect.bind(f.authority);
  f.authority.inspect=async(...a)=>{
    if(a[5]?.recipient==='8'){entered.resolve();await resume.promise;}
    return inspect(...a);
  };
  const wait=f.http('session',actor.token,undefined,426);
  await entered.promise;
  try {await f.http('manage',f.admin,release(),200,buildHeader('0.19.1'));}
  finally {resume.resolve();}
  assert.equal((await wait).error,'update_required');
  assert.equal(f.db.prepare('select count(*) n from device_usage where device_id=?').get(actor.requestId).n,0);
});

const v192=buildHeader('0.19.2');
const healthList=(f,token=f.admin)=>f.http('manage',token,{action:'list'},200,{...v192,...statsHeaders});
const healthSession=(f,token,health,version='0.19.2')=>
  f.http('session',token,undefined,200,{...buildHeader(version),'X-PaperBridge-Update':health});
const remind=(id,target='0.19.2')=>({action:'remind',id,target});

test('only a validated successful session can write its own bounded, latest update report',async t=>{
  const f=await fixture(t), a=f.client(), b=f.client('9','reader');
  for (const d of [a,b]) {await d.apply();await d.decide();}
  const now=Date.now();
  const sample='on|'+now+'|available|0.20.1';
  const report=await healthSession(f,a.token,sample);
  assert.equal(report.clientPolicy.mode,'off');
  assert(!JSON.stringify(report).includes('available'));
  const reportDB=()=>f.db.prepare('SELECT * FROM device_updates').all();
  assert.equal(reportDB().length,1);
  const list=await healthList(f);
  assert.equal(list.updateSupport,1);
  assert.equal(list.ownerUpdate.health,null);
  assert.deepEqual(list.items.find(d=>d.id===a.requestId).update.health,
    {checkedAt:now,automatic:'on',result:'available',offer:'0.20.1'});
  assert.equal(list.items.find(d=>d.id===b.requestId).update.health,null);
  for (const bad of ['on|1|never|','on|0|network|','on|'+now+'|unknown|','on|'+(now+600000)+'|current|',
    'plugin_off|'+now+'|install|leak','on|'+now+'|available|private-url','error|0|never|','x'.repeat(81),
    sample+'|extra','on|'+now+'|available|','on|0|never|url']) {
    await healthSession(f,b.token,bad);
  }
  await healthSession(f,b.token,sample,'0.19.1');
  assert.equal(reportDB().length,1);
  const next='global_off|0|never|';
  await healthSession(f,a.token,next);
  await healthSession(f,a.token,next);
  assert.equal(reportDB().length,1);
  assert.equal(reportDB()[0].health,next);
  assert(!JSON.stringify(reportDB()).includes('0.20.1'));
  await f.http('manage',a.token,{action:'list'},403,{...statsHeaders,...v192});
  for (const h of [statsHeaders,v192,{...statsHeaders,...buildHeader('0.19.1')}]) {
    const old=await f.http('manage',f.admin,{action:'list'},200,h);
    assert(!('updateSupport' in old) && !('ownerUpdate' in old) && old.items.every(d=>!('update' in d)));
  }
  await f.http('session',a.token,undefined,200,buildHeader('0.19.1'));
  assert.equal((await healthList(f)).items.find(d=>d.id===a.requestId).update.health,null);
  await a.decide('revoke');
  assert.equal(reportDB().length,0);
});

test('one optional targeted reminder survives restart, does not alter policy and clears on upgrade or revocation',async t=>{
  const f=await fixture(t), a=f.client(), b=f.client('9','reader');
  for (const d of [a,b]) {await d.apply();await d.decide();await f.http('session',d.token,undefined,200,buildHeader('0.19.1'));}
  const send=(status)=>f.http('manage',f.admin,remind(a.requestId),status,v192);
  const before=(await healthList(f)).clientPolicies;
  const sent=await send(200);
  assert.equal(sent.target,'0.19.2');
  const read=async()=> (await healthList(f)).items.find(d=>d.id===a.requestId).update.reminder;
  assert.deepEqual(await read(),{target:'0.19.2',sentAt:sent.sentAt,fetchedAt:0,state:'pending'});
  assert.equal((await send(409)).error,'reminder_cooldown');
  const other=await f.http('session',b.token,undefined,200,buildHeader('0.19.0'));
  assert.equal(other.clientPolicy.mode,'off');
  assert.equal((await read()).state,'pending');
  await f.restart();
  const old=await f.http('session',a.token,undefined,200,buildHeader('0.19.1'));
  assert.equal(old.clientPolicy.mode,'warn');
  assert.equal(old.clientPolicy.minimum,'0.19.2');
  assert.equal(old.clientPolicy.enforceAt,0);
  assert.equal(old.groups[0].write,true);
  assert.equal((await read()).state,'sent');
  const after=(await healthList(f)).clientPolicies;
  assert.deepEqual(before.rules,after.rules);
  assert.equal(before.revision,after.revision);
  assert.equal((await healthSession(f,a.token,'on|0|never|')).clientPolicy.mode,'off');
  assert.equal((await read()).state,'updated');
  assert.equal((await send(409)).error,'reminder_unavailable');
  await a.decide('revoke');
  await send(403);
});

test('only authorized manager roles may remind an eligible device using a stable public version',async t=>{
  const f=await fixture(t), a=f.client('8','admin'), b=f.client('9','reader'), c=f.client('10','admin');
  for (const d of [a,b,c]) {await d.apply();await d.decide();}
  const send=(sender,id,status,extra={},header=v192)=>f.http('manage',sender,{...remind(id),...extra},status,header);
  await send(f.admin,b.requestId,409);
  for (const d of [a,b,c]) await f.http('session',d.token,undefined,200,buildHeader('0.19.0'));
  for (const value of ['0.20.0','0.19.1','javascript:','0.19.2?foo',1]) await send(a.token,b.requestId,400,{target:value});
  await send(a.token,b.requestId,400,{message:'hello'});
  await send(f.admin,b.requestId,400,{url:'https://example.org'});
  await send(f.admin,b.requestId,400,{},buildHeader('0.19.1'));
  await send(a.token,a.requestId,403);
  await send(a.token,c.requestId,403);
  await send(a.token,f.config.membership.adminDevice,403);
  await send(b.token,c.requestId,403);
  await send(f.sibling,b.requestId,403);
  await send(a.token,randomUUID(),403);
  await send(a.token,b.requestId,200);
  await send(f.admin,c.requestId,200);
  assert.equal((await healthList(f,a.token)).items.length,1);
  assert.equal((await f.http('session',b.token,undefined,200,buildHeader('0.19.0'))).clientPolicy.mode,'warn');
  f.state.members.splice(f.state.members.indexOf(8),1);
  await send(f.admin,a.requestId,403);
});

test('group deadlines win, expiry and concurrent clicks never weaken controls or duplicate a reminder',async t=>{
  const f=await fixture(t), a=f.client();await a.apply();await a.decide();
  const old=buildHeader('0.19.0');
  const get=(code=200)=>f.http('session',a.token,undefined,code,old);
  await get();
  const ask=()=>fetch('http://127.0.0.1:'+f.port+'/v1/manage',{method:'POST',headers:{
    Authorization:'Bearer '+f.admin,'Content-Type':'application/json',...v192},body:JSON.stringify(remind(a.requestId))});
  const replies=await Promise.all([ask(),ask()]);
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,409]);
  await Promise.all(replies.map(r=>r.text()));
  f.db.prepare('UPDATE device_updates SET sent=sent-8*86400000').run();
  assert.equal((await get()).clientPolicy.mode,'off');
  assert.equal((await healthList(f)).items[0].update.reminder.state,'expired');
  await f.http('manage',f.admin,remind(a.requestId),200,v192);
  const rule=await f.http('manage',f.admin,release('0.19.1','required','initial',24),200,v192);
  const result=(await get()).clientPolicy;
  assert.equal(result.mode,'required');
  assert.equal(result.minimum,'0.19.1');
  await f.http('manage',f.admin,release('0.19.1','required',rule.revision),200,v192);
  await get(426);
  assert.equal((await healthList(f)).items[0].update.reminder.state,'pending');
});

test('losing the managed device while checking permissions leaves no pending reminder',async t=>{
  const f=await fixture(t), a=f.client();await a.apply();await a.decide();
  await f.http('session',a.token,undefined,200,buildHeader('0.19.1'));
  const inspect=f.authority.inspect.bind(f.authority);
  f.authority.inspect=async(...args)=>{
    const value=await inspect(...args);
    if (args[5]?.recipient==='8') f.db.prepare('UPDATE invitations SET revoked=1 WHERE id=?').run(a.requestId);
    return value;
  };
  await f.http('manage',f.admin,remind(a.requestId),403,v192);
  assert.equal(f.db.prepare('SELECT count(*) n FROM device_updates').get().n,0);
});

const route='groups/123/gaps';
async function gapFixture(t) {
  const objects=new Map();
  const f=await fixture(t,{
    async ensure(path,bytes){objects.set(path,bytes);},
    async read(path){await f.onRead?.();return objects.get(path);},
  });
  const a=f.client('8','member'), other=f.client('9','member'), admin=f.client('10','admin'), reader=f.client('11','reader');
  for(const user of [a,other,admin,reader]){await user.apply();await user.decide();}
  const policy=await f.manage(f.admin,{action:'policy',mode:'all',maxBytes:1048576,retry:true,revision:'initial'});
  const docs=new Map(), requests=[];
  function row(k,who=8,extra={}) {
    const value={key:k,version:55,meta:{createdByUser:{id:who,username:'sample',name:'Test member',links:{private:'secret-url'}}},
      data:{key:k,itemType:'attachment',contentType:'application/pdf',linkMode:'imported_file',
        dateAdded:new Date(policy.enabledAt+10000).toISOString(),filename:'private-file.pdf',...extra}};
    docs.set(k,value);
    return value;
  }
  const previous=f.authority.json.bind(f.authority);
  f.authority.json=async(k,path,context)=>{
    if(!path.startsWith('/groups/123/items'))return previous(k,path,context);
    if (path.includes('?')) {
      const lookup=path.split('itemKey=')[1].split('&')[0].split(',');
      requests.push(lookup);await f.onLookup?.();
      return lookup.map(v=>docs.get(v)).filter(Boolean);
    }
    return docs.get(path.split('/').at(-1));
  };
  const send=async(k,{version='55',token=a.token,generation=policy.generation}={})=>{
    const bytes=Buffer.from('%PDF-1.7\nsynthetic repair\n%%EOF');
    const r=await fetch('http://127.0.0.1:'+f.port+'/v1/groups/123/items/'+k,{
      method:'PUT',body:bytes,headers:{'X-Content-SHA256':sha(bytes),'X-Operation-ID':randomUUID(),
        'Content-Type':'application/pdf',Authorization:'Bearer '+token,'X-PaperBridge-Repair':version,
        ...(generation?{'X-PaperBridge-Auto':generation}:{})}});
    const result=await r.json();
    return result.error || result.status;
  };
  const gaps=(keys,purpose='repair',token=a.token,status=200)=>f.http(route,token,{purpose,keys},status);
  return {f,a,other,reader,admin,row,requests,gaps,send,policy,objects};
}
test('fresh comparison reports the creator of the active gap, distinct from the old published attachment',async t=>{
  const {f,a,row,gaps,send,requests,admin}=await gapFixture(t);
  assert.equal((await f.http('session',f.admin)).gapCheck,1);
  row('OLDFILE1');row('NEWFILE1');row('OLDTRASH',8,{deleted:1});
  assert.equal(await send('OLDFILE1'),'ready');
  const result=await gaps(['OLDFILE1','NEWFILE1','OLDTRASH'],'admin',admin.token);
  assert.deepEqual(requests,[['NEWFILE1','OLDTRASH']]);
  assert.deepEqual(result.items.map(v=>[v.key,v.creator,v.name]),[['NEWFILE1','8','Test member']]);
  assert.equal(result.examined,3);assert.equal(result.unavailable,1);
  assert(!/secret-url|private-file|uploadPath/.test(JSON.stringify(result)));
  const self=await gaps(['OLDFILE1','NEWFILE1'],'repair',a.token);
  assert.equal(self.items.length,1);assert.equal(self.items[0].key,'NEWFILE1');
  assert(!('name' in self.items[0]));
  assert.equal(await send('NEWFILE1'),'ready');
  assert.deepEqual((await gaps(['OLDFILE1','NEWFILE1'],'admin',f.admin)).items,[]);
  assert.equal(requests.length,2);
  assert.equal(f.db.prepare('SELECT count(*) n FROM publications').get().n,2);
});
test('member repair never returns other creators, unknown creators, official storage, older or unsupported rows',async t=>{
  const {row,gaps,policy,f}=await gapFixture(t);
  row('ALLOWED1');row('ANOTHER1',9);
  row('NOOWNER1').meta={};row('NOIDENT1',0);row('OLDENTRY',8,{dateAdded:new Date(policy.enabledAt-1).toISOString()});
  row('STANDARD',8,{md5:'a'.repeat(32)});row('BADDATE1',8,{dateAdded:'bad'});
  row('LINKFILE',8,{linkMode:'linked_file'});row('UNKNOWNT',8,{contentType:'video/mp4'});
  row('IMAGE001',8,{linkMode:'embedded_image',contentType:'image/png',parentItem:'NOTE0001'});
  const keys='ALLOWED1 ANOTHER1 NOOWNER1 NOIDENT1 OLDENTRY STANDARD BADDATE1 LINKFILE UNKNOWNT IMAGE001'.split(' ');
  assert.deepEqual((await gaps(keys)).items.map(x=>x.key),['ALLOWED1','IMAGE001']);
  const detail=await gaps(keys,'admin',f.admin);
  assert.equal(detail.items.length,8);
  assert.equal(detail.items.find(d=>d.key==='NOOWNER1').creator,null);
  assert.equal(detail.items.find(d=>d.key==='STANDARD').official,true);
  const p=await f.manage(f.admin,{action:'policy',mode:'pdf',maxBytes:1048576,retry:true,revision:policy.revision});
  assert.deepEqual((await gaps(keys)).items.map(x=>x.key),['ALLOWED1']);
  await f.manage(f.admin,{action:'policy',mode:'manual',maxBytes:1048576,retry:true,revision:p.revision});
  assert.deepEqual((await gaps(keys)).items,[]);
});
test('gap scope and malformed requests fail closed without a library scan',async t=>{
  const {f,a,gaps,reader,requests}=await gapFixture(t);
  for(const keys of [null,[],['x'],['MATCH001','MATCH001'],Array.from({length:129},(_,i)=>String(i).padStart(8,'0'))])
    await gaps(keys,'repair',a.token,400);
  await gaps(['MATCH001'],'admin',a.token,403);
  await gaps(['MATCH001'],'repair',reader.token,403);
  await gaps(['MATCH001'],'repair',f.sponsor.token,403);
  await gaps(['MATCH001'],'unknown',a.token,400);
  await f.http(route,a.token,{purpose:'repair',keys:['MATCH001'],filename:'secret'},400);
  await f.http('groups/456/gaps',f.admin,{purpose:'admin',keys:['MATCH001']},403);
  assert.equal(requests.length,0);
  assert.equal(f.db.prepare('select count(*) n from operations').get().n,0);
});
test('one comparison only, at most 24 official records and no durable backlog under contention',async t=>{
  const {f,row,gaps,requests}=await gapFixture(t);
  const gate=Promise.withResolvers(),seen=Promise.withResolvers();
  const keys=Array.from({length:128},(_,i)=>String(i).padStart(8,'0'));
  keys.forEach(k=>row(k));
  f.onLookup=async()=>{seen.resolve();await gate.promise;};
  const first=gaps(keys);
  await seen.promise;
  try{
    const responses=await Promise.all(Array.from({length:7},()=>gaps(keys,'admin',f.admin,503)));
    assert(responses.every(d=>d.error==='service_busy'));
  } finally {gate.resolve();}
  const page=await first;
  assert.equal(page.examined,24);assert.equal(page.items.length,24);
  assert.deepEqual(requests,[keys.slice(0,24)]);
  assert.equal(f.db.prepare('select count(*) n from operations').get().n,0);
});
test('a live denial or mid-comparison revocation cannot disclose creator details',async t=>{
  const {f,a,row,gaps}=await gapFixture(t);
  row('FRESHKEY');
  f.state.editing='admins';
  await gaps(['FRESHKEY'],'repair',a.token,403);
  f.state.editing='members';
  f.onLookup=()=>f.db.prepare('UPDATE invitations SET revoked=1 WHERE id=?').run(a.requestId);
  await gaps(['FRESHKEY'],'repair',a.token,401);
});
test('repair requires an unchanged version, creator, authorization and policy at admission and commit',async t=>{
  const {f,row,send,objects,other}=await gapFixture(t);
  const r=row('TARGET01');
  for (const opt of [{version:'54'},{version:'55x'},{generation:''},{token:other.token}])
    assert.equal(await send('TARGET01',opt),'repair_changed');
  assert.equal(await send('TARGET01',{generation:randomUUID()}),'policy_changed');
  assert.equal(objects.size,0);
  f.onRead=()=>{r.version++;};
  assert.equal(await send('TARGET01'),'repair_changed');
  assert.equal(f.db.prepare('SELECT count(*) n FROM manifests').get().n,0);
  assert.equal(objects.size,1);
  assert.equal(f.db.prepare('SELECT state FROM operations').get().state,'orphan');
});
test('inconsistent official gap replies are not recorded as missing',async t=>{
  const {f,row,gaps}=await gapFixture(t);
  const r=row('MISMATCH');
  r.data.key='DIFFKEY1';
  await gaps(['MISMATCH'],'admin',f.admin,503);
  r.data.key=r.key;r.version=0;
  await gaps(['MISMATCH'],'admin',f.admin,503);
  assert.equal(f.db.prepare('select count(*) n from operations').get().n,0);
});

test('paper totals are available only in a freshly authorized stats list, never in a member feed',async t=>{
  const f=await fixture(t);
  const a=f.client(),manager=f.client('9','admin');
  for(const d of [a,manager]) {await d.apply();await d.decide();}
  const head={...statsHeaders,'X-PaperBridge-Papers':'1'};
  const list=(token=f.admin,headers=head,status=200)=>f.http('manage',token,{action:'list'},status,headers);
  const {cursor}=await f.http('groups/123/changes?since=0',a.token);
  const send=value=>f.http('groups/123/changes?since='+cursor,a.token,undefined,200,
    {'X-PaperBridge-Coverage':value});
  await send('409/412/0');
  let calls=0;
  f.authority.paperPage=async(_,group,kind,keys,check)=>{
    check();calls++;
    assert.equal(group,'123');
    const data=kind==='details' ? keys.map(key=>({key,version:1,data:{
      key,version:1,itemType:'attachment',contentType:'application/pdf',linkMode:'imported_file',parentItem:'PAPER001'
    }})) : kind==='parents'? {PAPER001:1}:{FILE0001:1};
    return {version:1,count:Object.keys(data).length,data};
  };
  const id='123/FILE0001';
  f.db.prepare('INSERT INTO manifests VALUES (?,?,?)').run(id,JSON.stringify({mimeType:'application/pdf'}),'sample');
  assert.equal((await list(f.admin,statsHeaders)).stats.papers,undefined);
  await list(a.token,head,403);
  assert.equal(calls,0);
  const body=await list();
  assert.equal(body.stats.papers.total,1);
  assert.equal(body.items.find(d=>d.id===a.requestId).usage.coverage.total,412);
  assert.equal((await list(manager.token)).stats.papers.total,1);
  assert(!JSON.stringify(body).includes('FILE0001')&&!JSON.stringify(body).includes('PAPER001'));
  assert.equal(calls,3);
  assert.equal((await f.http('session',a.token)).papers,undefined);
  await manager.decide('revoke');
  await list(manager.token,head,401);
  assert.equal(calls,3);
});

test('admin revocation during a shared paper refresh prevents the response and the group write',async t=>{
  const f=await fixture(t),c=f.client('9','admin');
  await c.apply();await c.decide();
  f.authority.paperPage=async()=>{
    f.db.prepare('UPDATE invitations SET revoked=1 WHERE id=?').run(c.requestId);
    return {version:1,count:0,data:{}};
  };
  await f.http('manage',c.token,{action:'list'},401,{...statsHeaders,'X-PaperBridge-Papers':'1'});
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM group_papers').get().n,0);
});
