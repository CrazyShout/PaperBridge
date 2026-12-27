import test from 'node:test';
import assert from 'node:assert/strict';
import { usageView } from '../plugin/src/usage.ts';
const stats={version:1,now:Date.now(),total:40};
test('coverage is independent of transfer count, missing reports are distinct from zero',()=>{
  const progress=(present:number,total:number)=>usageView(stats,{...usage,coverage:{present,total,reported:stats.now}})?.coverage;
  assert.equal(progress(3,4)?.percent,75);
  assert.equal(progress(99,100)?.percent,99);
  assert.equal(progress(0,4)?.percent,0);
  assert.equal(progress(0,0)?.percent,null);
  assert.equal(progress(5,4),null);
  assert.equal(usageView(stats,usage)?.coverage,null);
});
const usage={seen:stats.now,checked:stats.now,indexed:32,uploads:1,upBytes:1024,
  downloads:10,downBytes:1048576,lastAt:stats.now,direction:'down',result:'ok'};
test('status uses server time, separates a new device from idle and never guesses missing progress',()=>{
  assert.equal(usageView(stats,usage)?.online,true);
  assert.equal(usageView({...stats,now:stats.now+300001},usage)?.online,false);
  assert.equal(usageView(stats,null)?.empty,true);
  assert.equal(usageView(stats,{...usage,indexed:null,checked:null})?.cells?.[1][1],'待同步');
  assert.equal(usageView(stats,usage)?.cells?.[1][1],'32 / 40');
  assert.equal(usageView(stats,usage)?.cells?.[3][2],'1 MiB');
});
test('unknown results, malformed metrics and untrusted timestamps stay out of the DOM',()=>{
  for (const field of [{upBytes:-1},{indexed:45},{direction:'url'},{result:'constructor'},
      {result:'hidden item key'},{seen:1e16},{lastAt:'today'},{checked:null}])
    assert.equal(usageView(stats,{...usage,...field}),undefined);
  assert.match(usageView(stats,{...usage,result:'busy'})!.result!,/下载失败/);
});
