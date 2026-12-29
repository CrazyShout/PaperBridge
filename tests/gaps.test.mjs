import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { canRepair, checkKeys, localPage, parseGaps } from '../plugin/src/gaps.ts';

const group='123', keys=['ABCD1234','EFGH5678'];
const row={key:keys[0],creator:'7',added:1000,parent:null,mimeType:'application/pdf',version:10};
const page={groupId:group,generation:'initial',examined:1,unavailable:0,purpose:'repair',items:[row]};

test('gap checks reject malformed, duplicate or unexamined keys on both sides of a page boundary',()=>{
  for (const input of [[],[keys[0],keys[0]],['K'],['ABCDEFG/'],[null],
    Array.from({length:129},(_,i)=>String(i).padStart(8,'0'))]) assert.throws(()=>checkKeys(input),/invalid_batch/);
  const read=fields=>parseGaps({...page,...fields},group,keys,'repair');
  assert.deepEqual(read({}).items,[row]);
  for (const fields of [
    {generation:'bad'},{purpose:'admin'},{groupId:'456'},{examined:0},{examined:3},
    {items:[{...row,key:keys[1]}]},{items:[row,row],examined:2},{unavailable:1},
    ...[{parent:'x'},{version:0},{added:'123'},{creator:'0'},{mimeType:'text/plain'}].map(x=>({items:[{...row,...x}]})),
  ]) assert.throws(()=>read(fields),/invalid_metadata/);
});

test('admin labels are text and unknown creators cannot authorize an upload',()=>{
  const read=fields=>parseGaps({...page,purpose:'admin',items:[{...row,name:'',official:false,...fields}]},group,keys,'admin');
  for(const name of [false,undefined,'<tag>','a\nb','\u202etest','x'.repeat(101)])
    assert.throws(()=>read({name}),/invalid_metadata/);
  assert.equal(read({name:'访客'}).items[0].name,'访客');
  const local={...row,synced:true,official:false};
  const policy={mode:'all',enabledAt:990};
  assert(canRepair(local,row,policy,'7'));
  for(const fields of [{creator:null},{creator:'8'},{added:null},{added:989},{official:true},{version:11}])
    assert.equal(canRepair(local,{...row,...fields},policy,'7'),false);
  assert.equal(canRepair(local,row,{...policy,mode:'manual'},'7'),false);
});

test('real SQLite keyset scan handles more than 2,048 rows, deletions and insertions between pages',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE items(itemID INTEGER PRIMARY KEY, key, libraryID, version, synced, dateAdded);'+
    'CREATE TABLE itemAttachments(itemID INTEGER PRIMARY KEY, parentItemID, linkMode, contentType, storageHash, storageModTime);'+
    'CREATE TABLE groupItems(itemID INTEGER PRIMARY KEY, createdByUserID);CREATE TABLE deletedItems(itemID INTEGER PRIMARY KEY)');
  const h={Zotero:{DB:{queryAsync:(sql,values)=>db.prepare(sql).all(...values)}}};
  const insert=db.prepare("INSERT INTO items VALUES(?,?,?,10,1,'2026-08-30 12:00:00')");
  const put=db.prepare('INSERT INTO itemAttachments VALUES(?,?,?,?,NULL,NULL)');
  const creator=db.prepare('INSERT INTO groupItems VALUES(?,?)');
  function add(i,{library=1,parent=null,link=0,mime='application/pdf',uid=7}={}){
    insert.run(i,String(i).padStart(8,'0'),library);
    put.run(i,parent,link,mime);creator.run(i,uid);
  }
  for(let i=1;i<=2051;i++)add(i);
  const a=await localPage(h,1);
  assert.equal(a.length,128);
  add(2052);
  db.exec('INSERT INTO deletedItems VALUES(99)');
  const seen=a.map(r=>r.id);
  for(;;){
    const part=await localPage(h,1,seen.at(-1));
    if(!part.length)break;
    assert(part.length<=128);
    seen.push(...part.map(r=>r.id));
  }
  assert.deepEqual(seen,Array.from({length:2051},(_,i)=>2051-i).filter(n=>n!==99));
  assert.equal((await localPage(h,1))[0].id,2052);
  add(2053,{library:2});add(2054,{parent:99});add(2055,{link:3});
  add(2056,{mime:'text/plain'});add(2057,{uid:8});add(2058);
  db.exec('UPDATE itemAttachments SET storageModTime=9 WHERE itemID=2058');
  add(2059,{parent:1,link:4,mime:'image/png'});add(2060,{link:4,mime:'image/png'});
  add(2061,{parent:2053});add(2062);db.exec('UPDATE items SET synced=0 WHERE itemID=2062');
  assert.deepEqual((await localPage(h,1)).slice(0,4).map(v=>v.id),[2059,2058,2057,2052]);
  const own={userId:'7',since:Date.parse('2026-08-30T12:00:00Z')};
  assert.deepEqual((await localPage(h,1,0,own)).slice(0,2).map(v=>v.id),[2059,2052]);
  assert.deepEqual(await localPage(h,1,0,{...own,since:own.since+1}),[]);
});
