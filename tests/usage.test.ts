import test from 'node:test';
import assert from 'node:assert/strict';
import { usageView } from '../plugin/src/usage.ts';
const stats={version:1,now:Date.now(),total:40};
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
