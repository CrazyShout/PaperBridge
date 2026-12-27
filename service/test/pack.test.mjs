import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../store.mjs';
import { sha } from '../common.mjs';
import { startService, nextReader } from '../service.mjs';
import { ZoteroAuthority } from '../zotero.mjs';
import { setGroupPolicy } from '../policy.mjs';
import { auditRecords } from '../integrity.mjs';
import { parsePack, packType, extent } from '../pack.mjs';
import { backupState, restoreState } from '../backup.mjs';

const pdf = Buffer.from('%PDF-1.7\nfirst-member');
const html = Buffer.from('<html>only-me</html>');
const gif = Buffer.from('GIF89a-last-member');
const bytes = Buffer.concat([Buffer.from('PBPACK1\n'), pdf, html, gif]);
const rows = [pdf, html, gif].map((b, i) =>
  ['FILE000' + i, 'BOOK0001', ['application/pdf', 'text/html', 'image/gif'][i],
   b.length, sha(b), randomUUID(), 1]);
const pub = () => 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + randomBytes(32).toString('base64').slice(0,43);
const secret = () => randomBytes(32).toString('hex');

async function fixture(t, count = 1, documents, maxBytes = 4194304) {
  const dir = await mkdtemp(path.join(tmpdir(), 'pb-pack-'));
  const state = { names: [], puts: 0, checks: 0, allowed: true };
  const ol = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const b of req) chunks.push(b);
    const url = new URL(req.url, 'http://local');
    const json = (data) => res.end(JSON.stringify({code:200,data}));
    if (url.pathname.endsWith('/mkdir')) return json(null);
    if (url.pathname.endsWith('/list')) {
      const { path: dir, refresh } = JSON.parse(Buffer.concat(chunks));
      assert.equal(refresh, true);
      const names = state.names.filter(p=>path.dirname(p)===dir);
      return json({content:names.map(p=>({name:path.basename(p),is_dir:false})),total:names.length});
    }
    if (url.pathname.endsWith('/get')) return json({sign:'fixture'});
    if (url.pathname.endsWith('/put')) {
      const file = decodeURIComponent(req.headers['file-path']);
      assert.equal(req.headers.overwrite,'false');
      assert.ok(!state.names.includes(file));
      state.names.push(file);
      state.puts++;
      if (state.hold) await state.hold;
      state.body = Buffer.concat(chunks);
      return json(null);
    }
    if (documents && url.pathname.endsWith('/op.pdf')) {
      const key = url.pathname.split('/').at(-3);
      const data = documents.get(key);
      assert.ok(data);
      res.setHeader('Content-Length', data.length);
      if (req.method === 'HEAD') {
        state.prepared?.push(key);
        state.firstHead?.resolve();
        return res.end();
      }
      if (state.paced) return state.paced(req,res,data);
      if (state.readGate) {
        state.readStarted.resolve();
        state.bodyOrder.push(key);
        state.active++;
        state.peak = Math.max(state.peak, state.active);
        await state.readGate.promise;
        state.active--;
      }
      return res.end(data);
    }
    if (url.pathname.endsWith('/pack.bin') || (url.pathname.includes('/packs-') && url.pathname.endsWith('.bin'))) {
      if (state.readGate && req.headers.range) {
        state.readStarted.resolve();
        await state.readGate.promise;
      }
      if (state.revoke) state.allowed = false;
      const b = Buffer.from(state.body);
      if (state.corrupt) b[10] ^= 1;
      if (req.headers.range && !state.ignoreRange) {
        state.range = req.headers.range;
        const [,from,to] = /bytes=(\d+)-(\d+)/.exec(state.range);
        res.writeHead(206, {'Content-Range':state.badRange ? 'bytes 0-1/2' : 'bytes '+from+'-'+to+'/'+b.length});
        return res.end(b.subarray(+from,+to+1));
      }
      if (state.corruptMiddle) b[8+pdf.length+4] ^= 1;
      return res.end(b);
    }
    res.writeHead(404);res.end();
  });
  await new Promise(r=>ol.listen(0,'127.0.0.1',r));
  const config = {
    stateDir:path.join(dir,'state'),storageNamespace:'unit_test_ns',port:0,groups:['123'],
    memberPort:31554,memberUser:'testforward',lowMemory:true,maxBytes,maxSpoolBytes:2*maxBytes,
    autoRenewSponsor:'7',openlistOrigin:'http://127.0.0.1:'+ol.address().port,
    openlistTokenFile:path.join(dir,'token'),membership:{
      siteId:randomUUID(),groupId:'123',origin:'https://join.example.org',hostKey:pub(),
      adminDevice:randomUUID(),host:'8.8.4.4',sshPort:22,
    },
  };
  await writeFile(config.openlistTokenFile,'fixture',{mode:0o600});
  const s=await Store.open(config);
  const owner=s.renewalTarget(s.addSession('unit_grant',['123'],true,'7').token).owner;
  const token=secret(), device=randomUUID();
  s.db.prepare('INSERT INTO invitations VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(device,sha(secret()),owner,'123','8',1,0,pub(),pub(),sha(token),0);
  const devices = [{ token, device, user: 8 }];
  for (let user = 9; user < 8 + count; user++) {
    const id = randomUUID(), bearer = secret();
    s.db.prepare('INSERT INTO invitations VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(id,sha(secret()),owner,'123',String(user),1,0,pub(),pub(),sha(bearer),0);
    devices.push({token: bearer, device: id, user});
  }
  const policy=setGroupPolicy(s.db,config,device,{mode:'all',revision:'initial',maxBytes:1048576,retry:true});
  await s.close();
  const authority=new ZoteroAuthority(config,{fetch:async(url)=>{
    const u=new URL(url);
    if (state.liveGate) {
      state.checkStarted.resolve();
      await state.liveGate.promise;
    }
    if (u.pathname==='/keys/current')return Response.json({userID:7,access:{groups:{123:{library:true,write:true}}}});
    if(u.pathname==='/groups/123')return Response.json({id:123,data:{
      type:'Private',owner:7,members:state.allowed?devices.map(d=>d.user):[],libraryEditing:'members',fileEditing:'members'}});
    const record=([key,parentItem,contentType])=>({key,version:1,data:{itemType:'attachment',
      key,parentItem,contentType,linkMode:'imported_file',deleted:state.denied===key}});
    if (u.search) {
      state.checks++;
      const selected = count === 1 ? rows : u.searchParams.get('itemKey').split(',').map(k => rows.find(r=>r[0]===k) ?? [k,'BOOK0001','text/html']);
      return Response.json(selected.map(record));
    }
    const key = u.pathname.split('/').at(-1);
    if (documents?.has(key)) return Response.json(record([key, null, 'application/pdf']));
    return Response.json(record(rows.find(r=>url.endsWith(r[0]))));
  }});
  let service=await startService(config,{authority});
  const run=async(memoryProbe,releasePages)=>{
    await service.close();
    service=await startService(config,{authority,memoryProbe,releasePages});
  };
  t.after(async()=>{if(service)await service.close();ol.closeAllConnections();ol.close();await rm(dir,{force:true,recursive:true});});
  const call=(route,opts={})=>fetch('http://127.0.0.1:'+service.port+'/v1/groups/123/'+route,
    {...opts,headers:{Authorization:'Bearer '+token,...opts.headers}});
  const send=(data=bytes,list=rows,generation=policy.generation)=>call('packs',{method:'PUT',body:data,headers:{
    'Content-Type':packType,'X-PaperBridge-Auto':generation,'X-PaperBridge-Pack':JSON.stringify(list)}});
  const get=(n=1)=>call('items/FILE000'+n+'/content',{headers:{'X-PaperBridge-Reader':'8/unit_test_ns'}});
  const backup=async()=>{
    await service.close();service=null;
    await backupState(config,path.join(dir,'backup'));
    return restoreState(config,path.join(dir,'backup'),path.join(dir,'restored'));
  };
  return {config,send,get,state,run,backup,call,devices,policy,get server(){return service.server;},get db(){return service.store.db;}};
}

test('history shows the original author, independent pack entries, live visibility and unknown legacy times',async t=>{
  const f = await fixture(t);
  const request = () => f.call('uploads?before=0');
  assert.equal((await f.send()).status,200);
  const first = await (await request()).json();
  assert.equal(first.next,null);
  assert.equal(first.uploads.length,3);
  assert.deepEqual(first.uploads.map(x=>x.attachmentKey),['FILE0002','FILE0001','FILE0000']);
  for (const entry of first.uploads) {
    assert.equal(entry.userId,'8');
    assert.ok(entry.at > 0 && entry.at <= Date.now());
    assert.deepEqual(Object.keys(entry).sort(),['at','attachmentKey','mimeType','sizeBytes','userId']);
  }
  assert.equal((await f.send()).status,200);
  await f.run();
  assert.deepEqual(await (await request()).json(),first);
  f.db.prepare('DELETE FROM publication_times WHERE identity=?').run('123/FILE0002');
  f.state.denied='FILE0001';
  const old = await (await request()).json();
  assert.equal(old.uploads[0].at,null);
  assert.equal(old.uploads.length,2);
  assert.ok(old.uploads.every(x=>x.attachmentKey!=='FILE0001'));
  f.state.allowed=false;
  assert.equal((await request()).status,403);
});

test('one verified provider write, three independent publications, restart, range and restore',async t=>{
  const f=await fixture(t);
  const r=await f.send();
  assert.equal(r.status,200);
  const data=await r.json();
  assert.equal(data.entries.length,3);
  assert.ok(!JSON.stringify(data).includes('pack.bin'));
  assert.equal(f.state.checks,2);
  assert.match(f.state.names[0], /\/packs-[0-9a-f-]{36}\/[0-9a-f-]{36}\.bin$/);
  assert.equal(f.db.prepare("SELECT value FROM meta WHERE name='pack-bucket:123'").get().value.split(':')[1], '1');
  assert.equal(f.db.prepare('select count(*) n from publications').get().n,3);
  assert.deepEqual(auditRecords(f.db,f.config),{invalidManifests:0,invalidOperations:0});
  await f.run();
  assert.equal((await f.send()).status,200);
  assert.equal(f.state.puts,1);
  const mid=await f.get();
  assert.equal(mid.status,200);
  assert.deepEqual(Buffer.from(await mid.arrayBuffer()),html);
  assert.equal(f.state.range,'bytes='+(8+pdf.length)+'-'+(7+pdf.length+html.length));
  assert.equal(mid.headers.get('X-PaperBridge-Extent'),'range');
  f.state.denied='FILE0001';
  assert.equal((await f.get()).status,403);
  assert.deepEqual(Buffer.from(await (await f.get(2)).arrayBuffer()),gif);
  assert.equal((await f.backup()).manifests,3);
});

test('ignored ranges stream just the requested file and never serve a corrupt extent',async t=>{
  const f=await fixture(t);
  assert.equal((await f.send()).status,200);
  f.state.badRange=true;
  assert.equal((await f.get()).status,503);
  f.state.ignoreRange=true;
  const r=await f.get();
  assert.deepEqual(Buffer.from(await r.arrayBuffer()),html);
  assert.equal(r.headers.get('X-PaperBridge-Extent'),'stream');
  f.state.corruptMiddle=true;
  assert.equal((await f.get()).status,503);
  assert.deepEqual(Buffer.from(await (await f.get(0)).arrayBuffer()),pdf);
});

test('invalid member, wrong parent, stale policy and bad digest cannot publish a partial pack',async t=>{
  const f=await fixture(t);
  const invalid=structuredClone(rows);
  invalid[1][1]='BADP0001';
  assert.equal((await f.send(bytes,invalid)).status,409);
  assert.equal((await f.send(bytes,rows,randomUUID())).status,409);
  const bad=Buffer.from(bytes);bad[15]^=1;
  assert.equal((await f.send(bad)).status,422);
  f.state.denied='FILE0002';
  assert.equal((await f.send()).status,409);
  assert.equal(f.state.puts,0);
  assert.equal(f.db.prepare('select count(*) n from operations').get().n,0);
  assert.deepEqual(await readdir(path.join(f.config.stateDir,'staging')),[]);
});

for(const scenario of ['corrupt','revoke']) test('failed '+scenario+' readback is invisible and retry reuses object',async t=>{
  const f=await fixture(t);f.state[scenario]=true;
  assert.equal((await f.send()).status,scenario==='revoke'?403:503);
  assert.equal(f.db.prepare('select count(*) n from manifests').get().n,0);
  f.state[scenario]=false;f.state.allowed=true;
  await f.run();
  assert.equal((await f.send()).status,200);
  assert.equal(f.state.puts,1);
  assert.equal(f.db.prepare('select count(*) n from manifests').get().n,3);
});

test('bounds, duplicate IDs, wrong sizes, and malformed extents fail closed',()=>{
  const parse=(list,n=bytes.length)=>parsePack({headers:{'content-type':packType,'x-paperbridge-auto':randomUUID(),
    'content-length':String(n),'x-paperbridge-pack':JSON.stringify(list)}},
    {lowMemory:true,membership:{groupId:'123'},storageNamespace:'unit_test_ns'},'123',
    {groups:['123'],issuer:'7',write:true,userId:'8',owner:randomUUID()});
  assert.equal(parse(rows).parts.length,3);
  assert.throws(()=>parse(rows,1));
  assert.throws(()=>parse([rows[0],rows[0]]));
  assert.throws(()=>parse([rows[0]]));
  assert.throws(()=>parse(Array(9).fill(rows[1])));
  const many=structuredClone(rows);
  for(const row of many)row[3]=1048576;
  assert.throws(()=>parse(many,3145736));
  assert.throws(()=>extent('abc#pb1#FILE0001#'+randomUUID()+'#-1#10#'+sha('x'),12));
});

for (const revoke of [false,true]) test(revoke
  ? 'eight distinct device grants share the queue, and revocation rejects a queued pack'
  : 'eight distinct grants cross the directory limit during concurrent full-size upload', async t => {
  const f = await fixture(t, 8);
  const bucket = randomUUID();
  const initial = revoke ? 0 : 124;
  if (initial) {
    f.db.prepare('INSERT INTO meta(name,value) VALUES (?,?)').run('pack-bucket:123', bucket + ':' + initial);
    for (let j = 0; j < initial; j++)
      f.state.names.push('/paperbridge/unit_test_ns/123/packs-' + bucket + '/' + randomUUID() + '.bin');
  }
  const release = Promise.withResolvers();
  f.state.hold = release.promise;
  const body = Buffer.alloc(262144, 97);
  body.write('<html>');
  const pack = Buffer.concat([Buffer.from('PBPACK1\n'), ...Array(8).fill(body)]);
  const indexes = f.devices.map((_, i) => Array.from({length: 8}, (_,j) =>
    ['TEST0' + i + '0' + j, 'BOOK0001', 'text/html', body.length, sha(body), randomUUID(), 1]));
  const send = (d, i) => {
    return f.call('packs', { method: 'PUT', body: pack, headers: {
      Authorization: 'Bearer ' + d.token, 'Content-Type': packType,
      'X-PaperBridge-Auto': f.policy.generation, 'X-PaperBridge-Pack': JSON.stringify(indexes[i]),
    }});
  };
  const requests = f.devices.map(send);
  try {
    for (let i=0; !f.state.puts && i<500; i++) await new Promise(r=>setTimeout(r,10));
    assert.equal(f.state.puts,1);
    const first = f.db.prepare('SELECT binding FROM operations LIMIT 1').get();
    const owner = JSON.parse(first.binding).owner;
    const blocked = revoke && f.devices.find(d => d.device !== owner);
    if (blocked) f.db.prepare('UPDATE invitations SET revoked=1 WHERE id=?').run(blocked.device);
    release.resolve();
    const responses = await Promise.all(requests);
    for (let i=0; i<8; i++) {
      const response = responses[i], d = f.devices[i];
      if (d === blocked) {
        assert.equal(response.status,401);
        await response.arrayBuffer();
        continue;
      }
      assert.equal(response.status,200);
      const data = await response.json();
      assert.equal(data.entries.length,8);
      assert.ok(data.entries.every(m => m.attachmentKey.startsWith('TEST0'+i)));
    }
    const grants = f.db.prepare('SELECT binding FROM operations').all().map(r=>JSON.parse(r.binding));
    const accepted = revoke ? 7 : 8;
    assert.equal(grants.length,8 * accepted);
    assert.equal(new Set(grants.map(g=>g.userId)).size,accepted);
    assert.ok(grants.every(g => g.owner === f.devices[Number(g.identity.at(-3))].device));
    assert.equal(f.state.puts,accepted);
    const directories = Map.groupBy(f.state.names, n => path.dirname(n));
    assert.deepEqual([...directories.values()].map(group => group.length), revoke ? [7] : [128, 4]);
    assert.equal(new Set(f.state.names).size, initial + accepted);
    if (!revoke) {
      const cursor = f.db.prepare("SELECT value FROM meta WHERE name='pack-bucket:123'").get().value;
      assert.equal(cursor.split(':')[1], '4');
      assert.notEqual(cursor.split(':')[0], bucket);
      await f.run();
      const replay = await Promise.all(f.devices.map(send));
      for (const response of replay) {
        assert.equal(response.status,200);
        assert.equal((await response.json()).entries.length,8);
      }
      assert.equal(f.state.puts,8);
      assert.equal(f.db.prepare("SELECT value FROM meta WHERE name='pack-bucket:123'").get().value,cursor);
    }
    const counters = f.db.prepare('SELECT uploads,up_bytes FROM device_usage').all();
    assert.equal(counters.length, revoke ? 7 : 8);
    assert(counters.every(r=>r.uploads===8 && r.up_bytes===8*body.length));
    assert.deepEqual(auditRecords(f.db,f.config),{invalidManifests:0,invalidOperations:0});
  } finally {
    release.resolve();
    await Promise.allSettled(requests);
  }
});

test('pack bucket rotates after 128 reservations and replays never allocate again', async t => {
  const f=await fixture(t);
  const prior = randomUUID();
  const counter = 'pack-bucket:123';
  f.db.prepare('INSERT INTO meta VALUES (?,?)').run(counter,prior+':128');
  assert.equal((await f.send()).status,200);
  const current = () => f.db.prepare('SELECT value FROM meta WHERE name=?').get(counter).value;
  const next = current();
  assert.notEqual(next.split(':')[0],prior);
  assert.equal(next.split(':')[1],'1');
  assert.equal(f.state.names[0],'/paperbridge/unit_test_ns/123/packs-'+next.split(':')[0]+'/'+rows[0][5]+'.bin');
  await f.run();
  assert.equal((await f.send()).status,200);
  assert.equal(current(),next);
  assert.equal(f.state.puts,1);
});

test('prior pack references survive a restart, including recovery after a lost commit', async t => {
  const f=await fixture(t);
  f.state.corrupt=true;
  assert.equal((await f.send()).status,503);
  const first = rows[0];
  const old = '/paperbridge/unit_test_ns/123/'+first[0]+'/'+first[5]+'/pack.bin';
  f.state.names=[old];
  for (const row of f.db.prepare('SELECT id,object FROM operations').all()) {
    const fields = row.object.split('#');
    fields[1]='pb1';fields[2]=first[0];
    f.db.prepare('UPDATE operations SET object=? WHERE id=?').run(fields.join('#'),row.id);
    assert.equal(extent(fields.join('#'),rows.find(x=>x[5]===row.id)[3]).cloud,old);
  }
  f.state.corrupt=false;
  await f.run();
  assert.equal((await f.send()).status,200);
  assert.equal(f.state.puts,1);
  assert.deepEqual(Buffer.from(await (await f.get()).arrayBuffer()),html);
  assert.deepEqual(auditRecords(f.db,f.config),{invalidManifests:0,invalidOperations:0});
  assert.equal((await f.backup()).manifests,3);
});

test('pack usage survives restart and replay, counts content only and classifies failures', async t=>{
  const f=await fixture(t);
  const read=()=>f.db.prepare('SELECT * FROM device_usage').get();
  assert.equal((await f.send()).status,200);
  assert.equal(read().uploads,3);
  assert.equal(read().up_bytes,bytes.length-8);
  await f.run();
  assert.equal((await f.send()).status,200);
  assert.equal(read().uploads,3);
  assert.equal(read().result,'unchanged');
  assert.equal((await f.call('items/FILE0001')).status,200);
  assert.equal(read().downloads,0);
  for (const n of [1,0,1]) await (await f.get(n)).arrayBuffer();
  assert.equal(read().downloads,3);
  assert.equal(read().down_bytes,2*html.length+pdf.length);
  f.state.ignoreRange=true;
  f.state.corruptMiddle=true;
  assert.equal((await f.get(1)).status,503);
  assert.equal(read().result,'integrity');
  assert.equal(read().downloads,3);
  assert.equal(read().direction,'down');
  assert.equal(f.db.prepare('SELECT count(*) n FROM device_usage').get().n,1);
  for (const r of rows) for (const part of [r[0],r[1],r[4],r[5]])
    assert(!JSON.stringify(read()).includes(part));
});

for (const revoke of [false, true]) {
  test('eight distinct readers recheck independent grants, revoked while queued = ' + revoke,
    {timeout: 10000}, async t => {
      const f = await fixture(t, 8);
      assert.equal((await f.send()).status, 200);
      f.state.readGate = Promise.withResolvers();
      f.state.readStarted = Promise.withResolvers();
      const entered = Promise.withResolvers();
      let count = 0;
      f.server.on('request', () => { if (++count === 8) entered.resolve(); });
      const read = d => f.call('items/FILE0001/content', {headers:{
        Authorization:'Bearer ' + d.token,
        'X-PaperBridge-Reader':d.user + '/unit_test_ns',
        'X-PaperBridge-SHA256':sha(html),
      }});
      const jobs = [read(f.devices[0])];
      try {
        await f.state.readStarted.promise;
        jobs.push(...f.devices.slice(1).map(read));
        await entered.promise;
        const overflow = await read(f.devices[0]);
        assert.equal(overflow.status,503);
        assert.equal((await overflow.json()).error,'service_busy');
        if (revoke) f.db.prepare('UPDATE invitations SET revoked=1 WHERE id=?').run(f.devices[7].device);
      } finally {
        f.state.readGate.resolve();
      }
      const results = await Promise.all(jobs);
      for (const [i,r] of results.entries()) {
        if (revoke && i === 7) {
          assert.equal(r.status,401);
          assert.deepEqual(await r.json(),{error:'needs_auth'});
          continue;
        }
        assert.equal(r.status,200);
        assert.equal(r.headers.get('x-paperbridge-reader'),f.devices[i].user + '/unit_test_ns');
        assert.deepEqual(Buffer.from(await r.arrayBuffer()),html);
      }
      const counts=f.db.prepare('SELECT downloads,down_bytes FROM device_usage').all();
      assert.equal(counts.length, revoke ? 7 : 8);
      assert.ok(counts.every(x=>x.downloads===1 && x.down_bytes===html.length));
    });
}

for (const revoke of [false, true]) {
  test('eight independent members queue eight different PDFs, revoke prepared head = ' + revoke,
    {timeout: 12000}, async t => {
      const docs = new Map(Array.from({length: 8}, (_, i) => [
        'DOC0000' + i, Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(131072, i)]),
      ]));
      const f = await fixture(t, 8, docs);
      const keys = [...docs.keys()];
      for (const [key, body] of docs) {
        const sent = await f.call('items/' + key, {method: 'PUT', body, headers: {
          'X-Content-SHA256': sha(body), 'X-Operation-ID': randomUUID(), 'Content-Type': 'application/pdf',
        }});
        assert.equal(sent.status, 200);
        await sent.json();
      }
      f.config.readCacheBytes = 2 * 1024 * 1024;
      await f.run();
      const s = f.state;
      Object.assign(s, {readGate:Promise.withResolvers(), readStarted:Promise.withResolvers(),
        firstHead:Promise.withResolvers(), prepared:[], bodyOrder:[], active:0, peak:0});
      const jobs = [];
      try {
        for (const [i, device] of f.devices.entries()) {
          const entered = new Promise(resolve => f.server.once('request', resolve));
          jobs.push(f.call('items/' + keys[i] + '/content', {headers:{
            Authorization: 'Bearer ' + device.token,
            'X-PaperBridge-Reader': device.user + '/unit_test_ns',
            'X-PaperBridge-SHA256': sha(docs.get(keys[i])),
          }}));
          await entered;
          if (i === 0) await s.readStarted.promise;
        }
        await s.firstHead.promise;
        assert.deepEqual(s.prepared, [keys[1]]);
        assert.deepEqual(s.bodyOrder, [keys[0]]);
        if (revoke) f.db.prepare('UPDATE invitations SET revoked=1 WHERE id=?').run(f.devices[1].device);
      } finally {
        s.readGate.resolve();
      }
      const received = await Promise.all(jobs);
      for (const [i,r] of received.entries()) {
        if (revoke && i === 1) {
          assert.equal(r.status, 401);
          assert.deepEqual(await r.json(), {error:'needs_auth'});
          continue;
        }
        assert.equal(r.status, 200);
        assert.equal(r.headers.get('x-paperbridge-reader'), f.devices[i].user + '/unit_test_ns');
        assert.deepEqual(Buffer.from(await r.arrayBuffer()), docs.get(keys[i]));
      }
      assert.equal(s.peak, 1);
      assert.deepEqual(s.bodyOrder, keys.filter((_,i) => !revoke || i !== 1));
      const counts=f.db.prepare('SELECT downloads,down_bytes FROM device_usage WHERE downloads>0').all();
      assert.equal(counts.length, revoke ? 7 : 8);
      assert.ok(counts.every(x=>x.downloads===1 && x.down_bytes===docs.get(keys[0]).length));
    });
}

test('eight distinct members hit eight cached PDFs and retain separate authorization and accounting',
  {timeout:12000}, async t => {
    const docs = new Map(Array.from({length:8}, (_,i) => [
      'DOC0000' + i, Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(131072, i)]),
    ]));
    const f = await fixture(t, 8, docs);
    f.config.readCacheBytes = 2 * 1024 * 1024;
    await f.run();
    for (const [key,body] of docs) {
      const res = await f.call('items/' + key, {method:'PUT',body,headers:{
        'X-Content-SHA256':sha(body), 'X-Operation-ID':randomUUID(), 'Content-Type':'application/pdf',
      }});
      assert.equal(res.status, 200);
      await res.json();
    }
    const s = f.state;
    Object.assign(s, {checkStarted:Promise.withResolvers(), liveGate:Promise.withResolvers(),
      readGate:Promise.withResolvers(), readStarted:Promise.withResolvers(), bodyOrder:[], active:0, peak:0});
    s.readGate.resolve();
    const jobs = [];
    try {
      for (const [i,d] of f.devices.entries()) {
        const key = 'DOC0000' + i;
        const entered = new Promise(resolve => f.server.once('request', resolve));
        jobs.push(f.call('items/' + key + '/content', {headers:{
          Authorization:'Bearer ' + d.token, 'X-PaperBridge-Reader':d.user + '/unit_test_ns',
          'X-PaperBridge-SHA256':sha(docs.get(key)),
        }}));
        await entered;
        if (!i) await s.checkStarted.promise;
      }
      const overflow = await f.call('items/DOC00000/content', {headers:{
        'X-PaperBridge-Reader':'8/unit_test_ns','X-PaperBridge-SHA256':sha(docs.get('DOC00000')),
      }});
      assert.equal(overflow.status, 503);
      assert.equal((await overflow.json()).error, 'service_busy');
    } finally { s.liveGate.resolve(); }
    await Promise.all(jobs.map(async (job,i) => {
      const res = await job;
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-paperbridge-cache'), 'hit');
      assert.equal(res.headers.get('x-paperbridge-reader'), f.devices[i].user + '/unit_test_ns');
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), docs.get('DOC0000' + i));
    }));
    assert.deepEqual(s.bodyOrder, []);
    const counts = f.db.prepare('SELECT downloads,down_bytes FROM device_usage WHERE downloads>0').all();
    assert.equal(counts.length, 8);
    assert.ok(counts.every(x => x.downloads === 1 && x.down_bytes === docs.get('DOC00000').length));
  });

test('stable priority, elapsed time and bypass barriers apply even to a draining duplicate',()=>{
  const reader = (identity,priority,passed=0,queuedAt=0) =>
    ({identity,rank:()=>priority,passed,queuedAt});
  const queue=[reader('large',4),reader('small',2),reader('hit',1),reader('second hit',1)];
  assert.equal(nextReader(queue,7999),2);
  assert.equal(nextReader(queue,8000),0);
  assert.equal(nextReader(queue,8000,'large'),-1);
  assert.equal(nextReader(queue,1,'hit'),3);
  queue[1].passed=2;
  assert.equal(nextReader(queue,1),1);
  queue[0].passed=2;
  assert.equal(nextReader(queue,1),0);
  assert.equal(nextReader(queue,1,'large'),-1);
  assert.deepEqual(queue.map(r=>r.passed),[2,2,0,0]);
});

test('bounded priority holds for every eight-reader mix of hot, small and large requests',()=>{
  for (let mix=0; mix<3**8; mix++) {
    const queue=Array.from({length:8},(_,i)=>{
      const priority=[0,2,4][Math.floor(mix / 3**i)%3];
      return {identity:i,queuedAt:i,passed:0,rank:()=>priority};
    });
    const history=[];
    while(queue.length) {
      const i=nextReader(queue,100);
      const chosen=queue[i];
      for(const older of queue.slice(0,i)) {
        assert.ok(older.rank()>chosen.rank());
        assert.ok(++older.passed<=2);
      }
      assert.equal(chosen.passed,history.filter(id=>id>chosen.identity).length);
      history.push(chosen.identity);
      queue.splice(i,1);
    }
  }
});

test('eight members: two cached or small reads can pass a large file, then it must run',
  {timeout:15000}, async t=>{
    const docs=new Map(Array.from({length:8},(_,i)=>['TEST000'+i,
      Buffer.concat([Buffer.from('%PDF-1.7\n'),Buffer.alloc(i===1?4300000:140000+i,i)])]));
    const keys=[...docs.keys()];
    const f=await fixture(t,8,docs,6291456);
    setGroupPolicy(f.db,f.config,f.devices[0].device,
      {mode:'all',revision:f.policy.revision,maxBytes:6291456,retry:true});
    for(const [key,body] of docs) {
      const uploaded=await f.call('items/'+key,{method:'PUT',body,headers:{
        'Content-Type':'application/pdf','X-Operation-ID':randomUUID(),'X-Content-SHA256':sha(body),
      }});
      assert.equal(uploaded.status,200);
      await uploaded.json();
    }
    f.config.readCacheBytes=6*1024*1024;
    await f.run();
    const read=(i,device=f.devices[i])=>f.call('items/'+keys[i]+'/content',{headers:{
      Authorization:'Bearer '+device.token,'X-PaperBridge-Reader':device.user+'/unit_test_ns',
      'X-PaperBridge-SHA256':sha(docs.get(keys[i])),
    }});
    // One file is cached. Its requester is last to arrive.
    await (await read(7)).arrayBuffer();
    const s=f.state;
    Object.assign(s,{readGate:Promise.withResolvers(),readStarted:Promise.withResolvers(),
      bodyOrder:[],active:0,peak:0});
    const jobs=[], order=[];
    f.server.prependListener('request',(req,res)=>{
      const original=res.setHeader;
      res.setHeader=function(k,v){
        if(k==='X-PaperBridge-Queue-Ms')order.push(keys.indexOf(req.url.split('/').at(-2)));
        return original.call(res,k,v);
      };
    });
    try {
      for(let i=0;i<8;i++){
        const entered=new Promise(r=>f.server.once('request',r));
        jobs.push(read(i).then(async r=>[r.status,sha(Buffer.from(await r.arrayBuffer()))]));
        await entered;
        if(i===0)await s.readStarted.promise;
      }
    } finally {s.readGate.resolve();}
    for(const [i,got] of (await Promise.all(jobs)).entries())
      assert.deepEqual(got,[200,sha(docs.get(keys[i]))]);
    assert.deepEqual(order,[0,7,2,1,3,4,5,6]);
    assert.equal(s.peak,1);
    assert.deepEqual(s.bodyOrder,[0,2,1,3,4,5,6].map(i=>keys[i]));
  });

test('a cold large leader yields to a small arrival once, never waits on a warmed body', {timeout:10000}, async t=>{
  const big=Buffer.concat([Buffer.from('%PDF-1.7\n'),Buffer.alloc(4200000)]);
  const small=Buffer.concat([Buffer.from('%PDF-1.7\n'),Buffer.alloc(150000)]);
  const docs=new Map([['COLD0001',big],['COLD0002',small]]);
  const f=await fixture(t,2,docs,6291456);
  setGroupPolicy(f.db,f.config,f.devices[0].device,{mode:'all',revision:f.policy.revision,maxBytes:6291456,retry:true});
  for(const [key,body] of docs){
    const r=await f.call('items/'+key,{method:'PUT',body,headers:{
      'Content-Type':'application/pdf','X-Operation-ID':randomUUID(),'X-Content-SHA256':sha(body),
    }});
    assert.equal(r.status,200);
    await r.json();
  }
  f.config.readCacheBytes=6291456;
  await f.run();
  const s=f.state;
  Object.assign(s,{readGate:Promise.withResolvers(),readStarted:Promise.withResolvers(),bodyOrder:[],active:0,peak:0});
  s.readGate.resolve();
  const read=(key,signal)=>f.call('items/'+key+'/content',{signal,headers:{
    'X-PaperBridge-Reader':'8/unit_test_ns','X-PaperBridge-SHA256':sha(docs.get(key)),
  }});
  const entered=new Promise(r=>f.server.once('request',r));
  const first=read('COLD0001');
  await entered;
  const second=read('COLD0002');
  const downloads=await Promise.all([first,second].map(async p=>sha(Buffer.from(await (await p).arrayBuffer()))));
  assert.deepEqual(downloads,[sha(big),sha(small)]);
  assert.deepEqual(s.bodyOrder,['COLD0002','COLD0001']);
  assert.equal(s.peak,1);
  const cached=await read('COLD0001');
  assert.equal(cached.headers.get('X-PaperBridge-Cache'),'hit');
  assert.equal(sha(Buffer.from(await cached.arrayBuffer())),sha(big));
  assert.equal(s.bodyOrder.length,2);
  await f.run();
  const ac=new AbortController();
  const started=new Promise(r=>f.server.once('request',r));
  const stopped=read('COLD0001',ac.signal);
  await started;
  ac.abort();
  await assert.rejects(stopped);
  const alone=await read('COLD0001');
  assert.equal(alone.status,200);
  assert.equal(sha(Buffer.from(await alone.arrayBuffer())),sha(big));
  assert.equal(s.bodyOrder.length,3);
});

test('eight devices use paired sockets for one cold PDF, one provider read, one charge per device',
  {timeout:18000}, async t => {
    const {createDecipheriv} = await import('node:crypto');
    const {gunzipSync} = await import('node:zlib');
    const bytes = Buffer.concat([Buffer.from('%PDF-1.7\n'),randomBytes(3*1024*1024)]);
    const digest = sha(bytes);
    const f = await fixture(t,8,new Map([['DOC00000',bytes]]));
    setGroupPolicy(f.db,f.config,f.devices[0].device,
      {mode:'all',revision:f.policy.revision,maxBytes:4194304,retry:true});
    const uploaded = await f.call('items/DOC00000',{method:'PUT',body:bytes,headers:{
      'X-Content-SHA256':digest,'X-Operation-ID':randomUUID(),'Content-Type':'application/pdf',
    }});
    assert.equal(uploaded.status,200);
    await uploaded.json();
    f.config.readCacheBytes = 4194304;
    await f.run();
    const s = f.state;
    Object.assign(s, {readGate:Promise.withResolvers(), readStarted:Promise.withResolvers(),
      bodyOrder:[], active:0, peak:0});
    function offer(device,id) {
      return new Promise((resolve,reject)=>{
        const req=http.get({hostname:'127.0.0.1',port:f.server.address().port,path:'/v1/paired',headers:{
          Host:'127.0.0.1:'+(f.config.memberPort+1),Authorization:'Bearer '+device.token,'X-PaperBridge-Pair':id,
        }},resolve);
        req.on('error',reject);
        t.after(()=>req.destroy());
      });
    }
    const pairs = await Promise.all(f.devices.map(async device=>{
      const id=randomBytes(16).toString('hex');
      const side=await offer(device,id);
      assert.equal(side.statusCode,200);
      assert.equal(side.headers['x-paperbridge-pair'],id);
      return {device,id,side};
    }));
    const duplicate = await offer(pairs[0].device,randomBytes(16).toString('hex'));
    duplicate.resume();
    assert.equal(duplicate.statusCode,503);
    const jobs = [];
    try {
      for (const {device,id,side} of pairs) {
        const entered = new Promise(resolve=>f.server.once('request',resolve));
        const response = f.call('items/DOC00000/content',{headers:{
          Authorization:'Bearer '+device.token,'X-PaperBridge-Reader':device.user+'/unit_test_ns',
          'X-PaperBridge-Pair':id,'X-PaperBridge-Gzip':'1','X-PaperBridge-Sealed':'1','X-PaperBridge-SHA256':digest,
        }});
        jobs.push((async()=>{
          const r=await response;
          assert.equal(r.status,200);
          assert.equal(r.headers.get('x-paperbridge-pair'),id);
          const [left,aux]=await Promise.all([r.arrayBuffer().then(b=>Buffer.from(b)),(async()=>{
            const chunks=[];
            for await (const b of side) chunks.push(b);
            return Buffer.concat(chunks);
          })()]);
          assert.deepEqual(aux.subarray(0,1024),Buffer.alloc(1024));
          const right=aux.subarray(1024),trailer=left.subarray(-72), first=left.subarray(0,-72);
          assert.ok(right.length>0 && right.length<=first.length);
          const decipher=createDecipheriv('aes-256-gcm',trailer.subarray(40),trailer.subarray(0,12));
          decipher.setAuthTag(trailer.subarray(12,28));
          decipher.setAAD(Buffer.from(digest,'hex'));
          const data=[];
          for(let i=0;i<first.length;i+=65536) {
            data.push(decipher.update(first.subarray(i,i+65536)),decipher.update(right.subarray(i,i+65536)));
          }
          data.push(decipher.final());
          assert.equal(sha(gunzipSync(Buffer.concat(data))),digest);
        })());
        await entered;
        if(jobs.length===1)await s.readStarted.promise;
      }
    } finally {
      s.readGate.resolve();
    }
    await Promise.all(jobs);
    assert.deepEqual(s.bodyOrder,['DOC00000']);
    const totals=f.db.prepare('SELECT downloads,down_bytes FROM device_usage WHERE downloads>0').all();
    assert.equal(totals.length,8);
    assert.ok(totals.every(x=>x.downloads===1 && x.down_bytes===bytes.length));
  });


test('eight distinct devices share a slow PDF, one exact continuation and eight verified deliveries',
  {timeout:20000},async t=>{
    const size=5042420;
    const data=Buffer.concat([Buffer.from('%PDF-1.7\n'),Buffer.alloc(size-9,42)]);
    const f=await fixture(t,8,new Map([['DOC00000',data]]),8388608);
    setGroupPolicy(f.db,f.config,f.devices[0].device,
      {mode:'all',revision:f.policy.revision,maxBytes:8388608,retry:true});
    const pub=await f.call('items/DOC00000',{method:'PUT',body:data,headers:{
      'X-Content-SHA256':sha(data),'X-Operation-ID':randomUUID(),'Content-Type':'application/pdf',
    }});
    assert.equal(pub.status,200);
    await pub.json();
    f.config.readCacheBytes=8*1024*1024;
    await f.run(()=>64*1048576);
    const started=Promise.withResolvers();
    const requests=[];
    let sent=0;
    f.state.paced=(req,res,body)=>{
      const range=req.headers.range;
      requests.push(range);
      if (range) {
        const offset=Number(range.slice(6).split('-')[0]);
        assert.ok(offset>0 && offset<=sent && offset<=2097152);
        assert.equal(range,'bytes='+offset+'-'+(size-1));
        res.writeHead(206,{'Content-Range':'bytes '+offset+'-'+(size-1)+'/'+size,
          'Content-Length':size-offset});
        return res.end(body.subarray(offset));
      }
      started.resolve();
      res.flushHeaders();
      const clock=setInterval(()=>{
        res.write(body.subarray(sent,sent+65536));
        sent+=65536;
        if(sent>=size)res.end();
      },200);
      res.on('close',()=>clearInterval(clock));
    };
    const receive=async d=>{
      const r=await f.call('items/DOC00000/content',{headers:{
        Authorization:'Bearer '+d.token,'X-PaperBridge-Reader':d.user+'/unit_test_ns',
        'X-PaperBridge-SHA256':sha(data),
      }});
      assert.equal(r.status,200);
      assert.equal(r.headers.get('x-paperbridge-reader'),d.user+'/unit_test_ns');
      assert.equal(sha(Buffer.from(await r.arrayBuffer())),sha(data));
      return r.headers.get('x-paperbridge-cache');
    };
    const leader=receive(f.devices[0]);
    await started.promise;
    const result=await Promise.all([leader,...f.devices.slice(1).map(receive)]);
    assert.deepEqual(result,['miss',...Array(7).fill('hit')]);
    assert.equal(requests.length,2);
    assert.equal(requests[0],undefined);
    assert.match(requests[1],/^bytes=[1-9]\d*-/);
    const rows=f.db.prepare('SELECT downloads,down_bytes FROM device_usage WHERE downloads>0').all();
    assert.equal(rows.length,8);
    assert.ok(rows.every(row=>row.downloads===1&&row.down_bytes===size));
  });

test('a third lane is scoped to one authorized device and yields to pressure and waiting readers',
  {timeout:20000},async t=>{
    const bytes = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(1500000)]);
    const f = await fixture(t,2,new Map([['DOC00000',bytes]]));
    setGroupPolicy(f.db,f.config,f.devices[0].device,
      {mode:'all',revision:f.policy.revision,maxBytes:4194304,retry:true});
    const upload = await f.call('items/DOC00000',{method:'PUT',body:bytes,headers:{
      'X-Content-SHA256':sha(bytes),'X-Operation-ID':randomUUID(),'Content-Type':'application/pdf',
    }});
    assert.equal(upload.status,200);
    await upload.json();
    f.config.readCacheBytes = 4*1024*1024;
    const get = (d)=>f.call('items/DOC00000/content',{headers:{
      Authorization:'Bearer '+d.token,'X-PaperBridge-Reader':d.user+'/unit_test_ns',
      'X-PaperBridge-SHA256':sha(bytes),'X-PaperBridge-Boost':'1','X-PaperBridge-Gzip':'1',
    }});
    const offer = d=>new Promise((resolve,reject)=>{
      const req=http.get({hostname:'127.0.0.1',port:f.server.address().port,path:'/v1/paired',headers:{
        Host:'127.0.0.1:'+(f.config.memberPort+2),Authorization:'Bearer '+d.token,
        'X-PaperBridge-Pair':randomBytes(16).toString('hex'),
      }},res=>{const status = res.statusCode; res.destroy(); resolve(status);});
      req.on('error',reject);
      t.after(()=>req.destroy());
    });
    const [a,b]=f.devices;
    const check=async (promise,grant)=>{
      const r=await promise;
      assert.equal(r.status,200);
      assert.equal(r.headers.get('x-paperbridge-boost'),grant);
      assert.deepEqual(Buffer.from(await r.arrayBuffer()),bytes);
    };
    // Prime a normal unsealed miss, then exercise the negotiated hit.
    const prime=async room=>{
      await f.run(()=>room*1048576);
      const r = await get(a);
      assert.equal(r.headers.get('x-paperbridge-cache'),'miss');
      await check(r,null);
    };
    await prime(27);
    await check(get(a),null);
    assert.equal(await offer(a),503);
    await prime(48);
    assert.equal(await offer(a),503);
    await check(get(a),'1');
    await check(get(b),null);
    assert.equal(await offer(b),503);
    assert.equal(await offer(a),200);
    Object.assign(f.state,{liveGate:Promise.withResolvers(),checkStarted:Promise.withResolvers()});
    const first=get(a);
    await f.state.checkStarted.promise;
    const entered=new Promise(resolve=>f.server.once('request',resolve));
    const second=get(b);
    await entered;
    try {
      assert.equal(await offer(a),503);
    } finally { f.state.liveGate.resolve(); }
    await check(first,null);
    await check(second,null);
  });

test('large hits remeasure headroom after hashing and preserve all stripes when the page hint works',
  {timeout:15000},async t=>{
    const {createDecipheriv}=await import('node:crypto');
    const {gunzipSync}=await import('node:zlib');
    const M=1048576;
    const data=Buffer.concat([Buffer.from('%PDF-1.7\n'),randomBytes(8*M)]);
    const digest=sha(data);
    const f=await fixture(t,1,new Map([['DOC00000',data]]),16*M);
    setGroupPolicy(f.db,f.config,f.devices[0].device,
      {mode:'all',revision:f.policy.revision,maxBytes:16*M,retry:true});
    const result=await f.call('items/DOC00000',{method:'PUT',body:data,headers:{
      'X-Content-SHA256':digest,'X-Operation-ID':randomUUID(),'Content-Type':'application/pdf',
    }});
    assert.equal(result.status,200);
    await result.json();
    f.config.readCacheBytes=16*M;
    let room=40, works=false, hints=0;
    await f.run(()=>room*M,async file=>{
      assert.equal((await file.stat()).size,data.length);
      if (room===26) {
        hints++;
        if (works) room=35;
      }
      return works;
    });
    const device=f.devices[0];
    const get=(headers={})=>f.call('items/DOC00000/content',{headers:{
      'X-PaperBridge-Reader':device.user+'/unit_test_ns','X-PaperBridge-SHA256':digest,
      'X-PaperBridge-Boost':'1','X-PaperBridge-Gzip':'1',...headers,
    }});
    for(const cached of [false,true]){
      const r=await get();
      assert.equal(r.headers.get('x-paperbridge-cache'),cached?'hit':'miss');
      assert.equal(sha(Buffer.from(await r.arrayBuffer())),digest);
      if(cached)assert.equal(r.headers.get('x-paperbridge-boost'),'1');
    }
    const offer=lane=>new Promise((resolve,reject)=>{
      const id=randomBytes(16).toString('hex');
      const req=http.get({hostname:'127.0.0.1',port:f.server.address().port,path:'/v1/paired',headers:{
        Host:'127.0.0.1:'+(f.config.memberPort+lane),Authorization:'Bearer '+device.token,
        'X-PaperBridge-Pair':id,
      }},res=>resolve({id,res}));
      req.on('error',reject);
      t.after(()=>req.destroy());
    });
    const collect=async res=>{
      const chunks=[];
      for await (const b of res) chunks.push(b);
      return Buffer.concat(chunks).subarray(1024);
    };
    for(const success of [true,false]){
      works=success;
      const [second,third]=await Promise.all([offer(1),offer(2)]);
      assert.equal(second.res.statusCode,200);
      assert.equal(third.res.statusCode,200);
      room=26;
      const before=hints;
      const r=await get({'X-PaperBridge-Pair':second.id,'X-PaperBridge-Third':third.id,'X-PaperBridge-Sealed':'1'});
      assert.equal(r.headers.get('x-paperbridge-pair'),second.id);
      assert.equal(r.headers.get('x-paperbridge-third'),success?third.id:null);
      assert.equal(r.headers.get('x-paperbridge-boost'),success?'1':null);
      assert.equal(hints,before+1);
      if(!success)third.res.destroy();
      const stripes=await Promise.all([r.arrayBuffer().then(b=>Buffer.from(b)),collect(second.res),
        ...success?[collect(third.res)]:[]]);
      const trailer=stripes[0].subarray(-72);
      stripes[0]=stripes[0].subarray(0,-72);
      const dec=createDecipheriv('aes-256-gcm',trailer.subarray(40),trailer.subarray(0,12));
      dec.setAuthTag(trailer.subarray(12,28));
      dec.setAAD(Buffer.from(digest,'hex'));
      const chunks=[];
      for(let i=0;i<stripes[0].length;i+=65536) {
        for(const b of stripes)chunks.push(dec.update(b.subarray(i,i+65536)));
      }
      chunks.push(dec.final());
      assert.equal(sha(gunzipSync(Buffer.concat(chunks))),digest);
    }
  });

test('a pending auxiliary socket cannot be claimed by a different bearer or reused', async()=>{
  const {pairPool,pairedOutput}=await import('../paired.mjs');
  const {EventEmitter}=await import('node:events');
  const pool=pairPool();
  const create=()=>{
    const res=new EventEmitter();
    res.setHeader=()=>{};
    res.write=data=>assert.deepEqual(data,Buffer.alloc(1024));
    res.destroy=()=>{res.destroyed=true;res.emit('close')};
    return res;
  };
  const id=randomBytes(16).toString('hex');
  const side=create();
  try {
    pool.offer('alice',id,side);
    assert.equal(pool.available('bob',id),false);
    assert.equal(pool.available('alice',id,2),false);
    assert.equal(pool.available('alice',id),true);
    assert.equal(pool.take('bob',id),undefined);
    assert.equal(pool.take('alice',id+'a'),undefined);
    assert.equal(pool.take('alice',id),side);
    assert.equal(pool.available('alice',id),false);
    assert.equal(pool.take('alice',id),undefined);
    const main=create();
    const pair=pairedOutput(main,side);
    side.destroy();
    assert.ok(main.destroyed);
    assert.throws(()=>pair.finish(Buffer.alloc(72)),/interrupted/);
    const pending=Array.from({length:8},()=>create());
    pending.forEach((res,i)=>pool.offer('token'+i,id,res));
    assert.throws(()=>pool.offer('other',id,create()),/service_busy/);
    pending[0].destroy();
    pool.offer('other',id,create());
    pool.close();
    assert.ok(pending.every(r=>r.destroyed));
  } finally {pool.close()}
});

test('changing the version floor during a pack prevents commit; upgrade reuses the staged object',async t=>{
  const {setClientPolicy}=await import('../client-policy.mjs');
  const f=await fixture(t);
  const gate=Promise.withResolvers();f.state.hold=gate.promise;
  const first=f.send();
  try {
    for(let n=0;n<300&&!f.state.puts;n++)await new Promise(r=>setTimeout(r,10));
    assert.equal(f.state.puts,1);
    setClientPolicy(f.db,f.config,{minimum:'0.19.1',mode:'required',graceHours:0,revision:'initial'},'0.19.1');
  } finally {gate.resolve();}
  const denied=await first;
  assert.equal(denied.status,426);
  assert.equal(f.db.prepare('SELECT count(*) n FROM publications').get().n,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM manifests').get().n,0);
  assert.equal((await f.send()).status,426);
  const r=await f.call('packs',{method:'PUT',body:bytes,headers:{'X-PaperBridge-Version':'0.19.1',
    'Content-Type':packType,'X-PaperBridge-Auto':f.policy.generation,'X-PaperBridge-Pack':JSON.stringify(rows)}});
  assert.equal(r.status,200);
  assert.equal((await r.json()).entries.length,3);
  assert.equal(f.state.puts,1);
  assert.equal(f.db.prepare('SELECT count(*) n FROM publications').get().n,3);
  assert.equal((await f.get()).status,426);
  const ok=await f.call('items/FILE0001/content',{headers:{'X-PaperBridge-Version':'0.19.1','X-PaperBridge-Reader':'8/unit_test_ns'}});
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()),html);
});
test('all eight active or queued requests obey an intervening required update', {timeout:10000},async t=>{
  const {setClientPolicy}=await import('../client-policy.mjs');
  const f=await fixture(t,8);
  assert.equal((await f.send()).status,200);
  const gate=Promise.withResolvers(), entered=Promise.withResolvers();
  f.state.readGate=gate;
  f.state.readStarted=Promise.withResolvers();
  let count=0;
  f.server.on('request',()=>{if(++count===8)entered.resolve();});
  const read=(d,v)=>f.call('items/FILE0001/content',{headers:{
    Authorization:'Bearer '+d.token,'X-PaperBridge-Reader':d.user+'/unit_test_ns',
    'X-PaperBridge-SHA256':sha(html),'X-PaperBridge-Version':v}});
  const jobs=[read(f.devices[0],'0.19.0')];
  try{
    await f.state.readStarted.promise;
    jobs.push(...f.devices.slice(1).map((d,i)=>read(d,i%2?'0.19.0':'0.19.1')));
    await entered.promise;
    setClientPolicy(f.db,f.config,{minimum:'0.19.1',mode:'required',graceHours:0,revision:'initial'},'0.19.1');
  }finally{gate.resolve();}
  for(const [i,r]of (await Promise.all(jobs)).entries()){
    assert.equal(r.status,i%2?200:426);
    if(i%2)assert.deepEqual(Buffer.from(await r.arrayBuffer()),html);
    else assert.equal((await r.json()).error,'update_required');
  }
  assert.equal(f.db.prepare('SELECT sum(downloads) n FROM device_usage').get().n,4);
  assert.equal(f.db.prepare('SELECT count(*) n FROM client_policy').get().n,1);
});
