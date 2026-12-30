import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { paperCounter, paperSchema } from '../papers.mjs';
import { ZoteroAuthority } from '../zotero.mjs';

function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE publications(seq INTEGER PRIMARY KEY AUTOINCREMENT,group_id TEXT,identity TEXT UNIQUE);
    CREATE TABLE manifests(identity TEXT PRIMARY KEY,json TEXT)`);
  paperSchema(db);
  const state = { now:1234000, room:48*1048576, version:8, active:{}, parents:{}, data:{}, calls:[] };
  function publish(k, parent, type = 'application/pdf', group = '123') {
    const id = group + '/' + k;
    db.prepare('INSERT INTO publications(group_id,identity) VALUES(?,?)').run(group,id);
    db.prepare('INSERT INTO manifests VALUES(?,?)').run(id,JSON.stringify({mimeType:type,groupId:group,attachmentKey:k,parentItemKey:parent}));
    state.active[k] = ++state.version;
    state.parents[parent || k] = state.version;
    state.data[k] = {key:k, parentItem:parent, linkMode:'imported_file', contentType:type, itemType:'attachment'};
  }
  const authority = { async paperPage(key,group,kind,keys,guard,signal) {
    assert.equal(key,'owner');
    assert.equal(group,'123');
    guard();
    state.calls.push([kind,keys?.length]);
    await state.hook?.(kind,signal);
    const data = kind === 'attachments' ? state.active : kind === 'parents' ? state.parents :
      keys.map(k => ({key:k,version:state.active[k],data:{...state.data[k],version:state.active[k]}}));
    const page = {version:state.version,data,count:Object.keys(data).length};
    state.mutate?.(page, kind);
    return page;
  }};
  const make = () => paperCounter(db,'123',authority,()=>state.room,()=>state.now);
  const counter = make();
  return {db,state,publish,make,counter,read:(check = ()=>{})=>counter.read('owner',check)};
}

test('the server counts active PDF parents once, standalone files once, and never uses a device total',async t=>{
  const {db,state,publish,read,make}=setup(t);
  publish('FILE0001','PAPER001'); publish('FILE0002','PAPER001');
  publish('FILE0003',null); publish('FILE0004','PAPER002','image/png');
  publish('FILE0005','PAPER003','text/html'); publish('FILE0006','PAPER004','application/pdf','456');
  publish('FILE0007','PAPER005'); publish('FILE0008','PAPER006');
  delete state.active.FILE0007; delete state.parents.PAPER006;
  assert.deepEqual(await read(),{total:2,checked:state.now,stale:false});
  assert.equal(state.calls.length,3);
  assert.deepEqual(await make().read('owner',()=>{}),{total:2,checked:state.now,stale:false});
  assert.equal(state.calls.length,3);
  publish('FILE0009','PAPER007');
  assert.equal((await read()).total,3);
  assert.deepEqual(state.calls.at(-1),['details',1]);
  assert.deepEqual(db.prepare('pragma table_info(group_papers)').all().map(c=>c.name),
    ['group_id','total','position','library_version','checked']);
  assert.deepEqual(db.prepare('pragma table_info(paper_parents)').all().map(c=>c.name),
    ['identity','item_version','paper']);
});

test('changing Zotero data without publishing handles trash, restoration, reparenting and MIME changes',async t=>{
  const {state,publish,read}=setup(t);
  publish('FILE0001','PAPER001'); publish('FILE0002','PAPER002');
  const refresh = async expected => {
    state.now+=31000;state.version++;
    assert.deepEqual(await read(),{total:expected,stale:false,checked:state.now});
  };
  await refresh(2);
  delete state.parents.PAPER002;
  await refresh(1);
  state.parents.PAPER002=++state.version;
  await refresh(2);
  state.data.FILE0002.parentItem='PAPER001';state.active.FILE0002=++state.version;
  await refresh(1);
  state.data.FILE0002.contentType='text/html';state.active.FILE0002=++state.version;
  delete state.active.FILE0001;
  await refresh(0);
  state.data.FILE0002.contentType='application/pdf';state.active.FILE0002=++state.version;
  await refresh(1);
});

test('eight simultaneous reads coalesce and one revoked reader cannot obtain the result',async t=>{
  const {state,publish,read}=setup(t);
  for(let i=0;i<415;i++)publish('F'+String(i).padStart(7,'0'),null);
  let revoked=false;
  const checks=Array.from({length:8},(_,i)=>read(()=>{if(revoked&&i===5)throw Error('revoked');}));
  revoked=true;
  const values=await Promise.allSettled(checks);
  assert.equal(values.filter(x=>x.status==='fulfilled'&&x.value.total===415).length,7);
  assert.equal(values[5].reason.message,'revoked');
  assert.equal(state.calls.length,2+Math.ceil(415/24));
  assert.ok(state.calls.every(([,n])=>!n||n<=24));
  state.now+=31000;
  assert.equal((await read()).total,415);
  assert.equal(state.calls.length,3+Math.ceil(415/24));
  assert.equal(state.calls.at(-1)[0],'attachments');
});

test('no API work under pressure, stale snapshot after failure, no partial writes to group count',async t=>{
  const {state,publish,read,db}=setup(t);
  publish('FILE0001','PAPER001');
  state.room=2*1048576;
  assert.deepEqual(await read(),{total:null,checked:null,stale:true});
  assert.equal(state.calls.length,0);
  state.room=40*1048576;
  const old=await read();
  publish('FILE0002','PAPER002');
  const stale={...old,total:2,stale:true};
  state.hook=async kind=>{if(kind==='details')state.room=0;};
  assert.deepEqual(await read(),stale);
  state.room=40*1048576;state.hook=null;
  assert.deepEqual(await read(),stale);
  for(const mutate of [
    (p,k)=>{if(k==='parents')p.version++;},
    p=>{p.count++;},(p,k)=>{if(k==='attachments')p.count=17000;},
    (p,k)=>{if(k==='details')p.data[0].version++;},
    (p,k)=>{if(k==='details')p.data[0].data.parentItem='invalid';},
    (p,k)=>{if(k==='details')p.data[0].data.key='FILE9999';},
    (p,k)=>{if(k==='details')p.data=[];},()=>{throw Error('upstream');},
  ]){
    state.now+=5100;state.mutate=mutate;
    assert.deepEqual(await read(),stale);
    assert.equal(db.prepare('select total from group_papers').get().total,2);
  }
  state.mutate=null;state.now+=5100;
  assert.deepEqual(await read(),{total:2,stale:false,checked:state.now});
});

test('a commit racing a scan cannot be hidden under a newer cursor',async t=>{
  const {state,publish,read}=setup(t);
  publish('FILE0001',null);
  state.hook=async kind=>{if(kind==='details')publish('FILE0002',null);};
  assert.equal((await read()).total,null);
  state.hook=null;state.now+=6000;
  assert.equal((await read()).total,2);
});

test('cold scans continue in bounded pages without marking an incomplete count ready',async t=>{
  const {state,publish,read,db}=setup(t);
  for(let i=0;i<880;i++)publish('F'+String(i).padStart(7,'0'),null);
  assert.equal((await read()).total,null);
  assert.equal(state.calls.length,34);
  assert.equal(db.prepare('select count(*) n from paper_parents').get().n,768);
  state.now+=6000;
  assert.equal((await read()).total,880);
  assert.equal(state.calls.length,34+2+Math.ceil((880-768)/24));
});

test('unavailable statistics cannot retain requests or block shutdown',async t=>{
  const {counter,read,state}=setup(t);
  const started=Promise.withResolvers();
  state.hook=async(_,signal)=>{
    started.resolve();
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    signal.throwIfAborted();
  };
  const work=read();await started.promise;counter.stop();
  assert.equal((await work).total,null);
});

test('only bounded Zotero version and detail reads with complete headers are accepted',async()=>{
  let count=0, invalid=false;
  const z=new ZoteroAuthority({groups:['123']},{fetch:async(url,options)=>{
    assert.equal(new URL(url).origin,'https://api.zotero.org');
    assert.equal(options.redirect,'error');count++;
    return Response.json({FILE0001:2},{headers:{'Total-Results':'1','Last-Modified-Version':'2',
      ...(invalid?{Link:'<https://api.zotero.org/next>; rel="next"'}:{})}});
  }});
  const page=await z.paperPage('key','123','attachments');
  assert.equal(page.version,2);assert.equal(page.count,1);
  await assert.rejects(z.paperPage('key','999','parents'),/invalid_official_path/);
  await assert.rejects(z.paperPage('key','123','details',['../']),/invalid_batch/);
  await assert.rejects(z.paperPage('key','123','details',Array(25).fill('FILE0001')),/invalid_batch/);
  await assert.rejects(z.json('key','/groups/123/items/top?format=versions'),/invalid_official_path/);
  assert.equal(count,1);
  invalid=true;
  await assert.rejects(z.paperPage('key','123','parents'),/authorization_unavailable/);
  z.close();
});

test('single and batch inserts update a warm count atomically without another member report',async t=>{
  const {db,state,publish,read}=setup(t);
  publish('FILE0001','PAPER001');await read();
  const total=()=>db.prepare('SELECT total FROM group_papers').get().total;
  assert.equal(total(),1);
  db.exec('BEGIN IMMEDIATE');
  publish('FILE0002','PAPER002');publish('FILE0003','PAPER002');
  assert.equal(total(),2);
  db.exec('ROLLBACK');
  assert.equal(total(),1);
  db.exec('BEGIN IMMEDIATE');
  publish('FILE0002','PAPER002');publish('FILE0003','PAPER002');
  publish('FILE0004','PAPER001');publish('FILE0005',null);
  publish('FILE0006','PAPER003','text/html');publish('FILE0007',null,'application/pdf','456');
  db.exec('COMMIT');
  assert.equal(total(),3);
  state.room=0;
  assert.deepEqual(await read(),{total:3,checked:state.now,stale:true});
  state.room=60*1048576;
  assert.equal((await read()).total,3);
  assert.equal(db.prepare('SELECT count(*) AS n FROM group_paper_keys').get().n,3);
});

test('first count runs under a verified sponsor, never under activity of a particular device',async t=>{
  const {primePapers}=await import('../membership.mjs');
  const {counter,db,publish,state}=setup(t);
  db.exec(`CREATE TABLE sessions(user_id TEXT,owner TEXT,expires INTEGER,sealed TEXT,canwrite INTEGER,groups_json TEXT);
    CREATE TABLE sponsor_leases(owner TEXT,until_ms INTEGER);
    INSERT INTO sessions VALUES('7','origin',9000000000000,'opaque',1,'["123"]');`);
  const store={db,unseal:s=>s==='opaque'?'owner':''};
  const config={autoRenewSponsor:'7',membership:{groupId:'123'}};
  let userId='8',calls=0;
  const auth={inspect:async(k,g,i,w,p,ctx)=>{
    calls++;assert(k==='owner'&&g==='123'&&!i&&w&&ctx.fresh&&ctx.requireAdmin);
    ctx.beforeNetwork();
    return {userId,write:true};
  }};
  publish('FILE0001','PAPER001');
  await assert.rejects(primePapers(store,config,auth,counter));
  assert.equal(state.calls.length,0);
  userId='7';
  assert.equal((await primePapers(store,config,auth,counter)).total,1);
  assert.equal(await primePapers(store,config,auth,counter),undefined);
  assert.equal(calls,2);
});
