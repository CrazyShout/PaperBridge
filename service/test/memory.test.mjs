import assert from 'node:assert/strict';
import test from 'node:test';
import { memoryProbe, MemoryBudget, releasePages } from '../memory.mjs';
import { ReadCache } from '../read-cache.mjs';
import { nextReader } from '../service.mjs';
import { open, mkdtemp, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const M = 1024 * 1024;

test('tightest cgroup v2 ancestor and available host memory govern a service with an unlimited leaf',()=>{
  const data = new Map([
    ['/proc/self/cgroup','0::/group/app'],
    ['/sys/fs/cgroup/group/app/memory.high','max'],
    ['/sys/fs/cgroup/group/app/memory.max','max'],
    ['/sys/fs/cgroup/group/memory.high',String(240*M)],
    ['/sys/fs/cgroup/group/memory.max',String(304*M)],
    ['/sys/fs/cgroup/group/memory.current',String(205*M)],
  ]);
  const probe = memoryProbe({linux:true,available:()=>512*M,read:p=>{
    if (!data.has(p)) throw Error('no counter');
    return data.get(p);
  }});
  assert.equal(probe(),35*M);
  data.set('/proc/meminfo','MemAvailable: 1024 kB');
  assert.equal(probe(),M);
  data.delete('/sys/fs/cgroup/group/memory.current');
  assert.equal(probe(),0);
  assert.equal(memoryProbe({linux:false,available:()=>8*M})(),8*M);
});

test('pause, shrink, critical shutdown of idle retention and slow growth with hysteresis',()=>{
  let room=128*M, now=0;
  const b=new MemoryBudget(32*M,()=>room,()=>now);
  const step=(m,delta=0)=>{room=m*M;now+=delta;return b.refresh()/M};
  assert.equal(step(100),32);
  assert.equal(step(42),24);
  assert.equal(b.paused,false);
  assert.equal(step(32),24);
  assert.equal(b.paused,true);
  assert.equal(step(16),8);
  assert.equal(step(9),0);
  assert.equal(step(100,1),0);
  assert.equal(step(12,4999),0);
  assert.equal(step(100,1),0);
  assert.equal(step(100,5000),8);
  assert.equal(b.paused,false);
  assert.equal(step(100,1),8);
  assert.equal(step(100,5000),24);
  assert.equal(step(100,1),24);
  assert.equal(step(100,5000),32);
  assert.equal(new MemoryBudget(3*M,()=>32*M).refresh(),3*M);
  assert.equal(new MemoryBudget(M,()=>{throw Error('unavailable')}).refresh(),0);
});

test('only idle files are reclaimed, and a late return cannot evict a smaller useful cache',async()=>{
  let room=100*M;
  const b=new MemoryBudget(32*M,()=>room);
  const cache=new ReadCache({},32*M,undefined,b,async()=>false);
  const closed=[];
  function make(n,size) {
    const e={object:String(n),manifest:{sha256:'a'.repeat(64),sizeBytes:size*M}};
    return [e,{size:size*M,close:async()=>closed.push(n)}];
  }
  const first=make(1,3),second=make(2,5),third=make(3,4),active=make(4,12);
  for(const row of [first,second,third,active])await cache.remember(...row);
  assert.equal(cache.take(active[0]),active[1]);
  room=16*M;
  await cache.rebalance();
  assert.deepEqual(closed,[1,2]);
  await cache.remember(...active);
  assert.deepEqual(closed,[1,2,4]);
  assert.ok(cache.resident(third[0]));
  room=0;
  await cache.rebalance();
  assert.equal(cache.bytes,0);
  assert.deepEqual(closed,[1,2,4,3]);
  await cache.close();
});

test('page hint failure leaves the verified cache available within the logical budget',async()=>{
  const b=new MemoryBudget(32*M,()=>40*M);
  const cache=new ReadCache({},32*M,undefined,b,async()=>{throw Error('unsupported')});
  const entry={object:'x',manifest:{sha256:'a'.repeat(64),sizeBytes:M}};
  await cache.remember(entry,{size:M,close:async()=>{}});
  assert.equal(cache.cooled,0);
  assert.ok(cache.resident(entry));
  await cache.close();
});

test('live headroom changes immediately without resetting pressure recovery',()=>{
  let now=0,room=17*M;
  const b=new MemoryBudget(32*M,()=>room,()=>now);
  assert.equal(b.level,2);
  room=64*M;
  b.refresh();
  now=4900;
  for (const bad of [NaN, Infinity, -1, 0, undefined]) {
    room=bad;
    assert.equal(b.availableNow(),0);
    assert.equal(b.level,2);
    assert.equal(b.room,64*M);
  }
  room=64*M;
  now=5001;
  assert.equal(b.refresh(),24*M);
  room=27*M;
  assert.equal(b.availableNow(),27*M);
  assert.equal(b.room,64*M);
});
test('a checked large file may shed clean pages once in the narrow admission window',async()=>{
  let room=40*M,calls=0,fail=false;
  const b=new MemoryBudget(32*M,()=>room);
  const file={};
  const cache=new ReadCache({},32*M,undefined,b,async fd=>{
    calls++;
    assert.equal(fd,file);
    if (fail) throw Error('page hint unavailable');
    return true;
  });
  const slot={file,size:9*M};
  for(const n of [0,10,17,30,52]) {
    room=n*M;
    await cache.coolVerified(slot);
  }
  room=26*M;
  await cache.coolVerified({file,size:4*M});
  assert.equal(calls,0);
  await cache.coolVerified(slot);
  assert.equal(calls,1);
  assert.equal(cache.cooled,1);
  fail=true;
  await cache.coolVerified(slot);
  assert.equal(calls,2);
  assert.equal(cache.cooled,1);
  room=16*M;
  await cache.rebalance();
  room=26*M;
  await cache.coolVerified(slot);
  assert.equal(calls,2);
  assert.equal(cache.bytes,0);
  assert.equal(b.level,2);
  await cache.close();
});

test('device rotation only on all hits, with a hard bypass ceiling and duplicate exclusion',()=>{
  const entry=(id,device,rank,hit=true)=>({identity:id,device,rank:()=>rank,hot:()=>hit,queuedAt:0,passed:0});
  const rows=[entry(1,'A',0),entry(2,'A',1),entry(3,'B',1),entry(4,'B',0)];
  assert.equal(nextReader(rows,1,undefined,'A'),3);
  assert.equal(nextReader(rows,1,4,'A'),2);
  rows[0].passed=2;
  assert.equal(nextReader(rows,1,undefined,'A'),0);
  rows[0].passed=0;
  assert.equal(nextReader(rows,8000,undefined,'A'),0);
  rows.push(entry(5,'B',2,false));
  assert.equal(nextReader(rows,1,undefined,'A'),0);
});

test('page advice leaves bytes and caller offset intact and ignores linked files', async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'pb-cache-'));
  const name=path.join(dir,'test');
  const file=await open(name,'wx+',0o600);
  t.after(async()=>{await file.close();await rm(dir,{recursive:true,force:true})});
  await file.writeFile(Buffer.alloc(512*1024,65));
  assert.equal(await releasePages(file),false);
  await unlink(name);
  await releasePages(file);
  assert.equal((await file.read(Buffer.alloc(1))).bytesRead,0);
  const read=Buffer.alloc(512*1024);
  assert.equal((await file.read(read,0,read.length,0)).bytesRead,read.length);
  assert.deepEqual(read,Buffer.alloc(read.length,65));
});
