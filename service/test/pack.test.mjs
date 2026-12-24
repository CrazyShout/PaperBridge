import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../store.mjs';
import { sha } from '../common.mjs';
import { startService } from '../service.mjs';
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

async function fixture(t, count = 1) {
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
    if (url.pathname.endsWith('/pack.bin') || (url.pathname.includes('/packs-') && url.pathname.endsWith('.bin'))) {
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
    memberPort:31554,memberUser:'testforward',lowMemory:true,maxBytes:4194304,maxSpoolBytes:8388608,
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
    if (u.pathname==='/keys/current')return Response.json({userID:7,access:{groups:{123:{library:true,write:true}}}});
    if(u.pathname==='/groups/123')return Response.json({id:123,data:{
      type:'Private',owner:7,members:state.allowed?devices.map(d=>d.user):[],libraryEditing:'members',fileEditing:'members'}});
    const record=([key,parentItem,contentType])=>({key,version:1,data:{itemType:'attachment',
      key,parentItem,contentType,linkMode:'imported_file',deleted:state.denied===key}});
    if (u.search) {
      state.checks++;
      const selected = count === 1 ? rows : u.searchParams.get('itemKey').split(',').map(k => [k,'BOOK0001','text/html']);
      return Response.json(selected.map(record));
    }
    return Response.json(record(rows.find(r=>url.endsWith(r[0]))));
  }});
  let service=await startService(config,{authority});
  const run=async()=>{await service.close();service=await startService(config,{authority});};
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
  return {config,send,get,state,run,backup,call,devices,policy,get db(){return service.store.db;}};
}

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
