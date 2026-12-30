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
  assert.equal(usageView(stats,{...usage,indexed:null,checked:null})?.directory?.label,'待同步');
  assert.equal(usageView(stats,usage)?.directory?.progress,'32 / 40 条');
  assert.equal(usageView(stats,usage)?.downloaded?.size,'1 MiB');
});
test('unknown results, malformed metrics and untrusted timestamps stay out of the DOM',()=>{
  for (const field of [{upBytes:-1},{indexed:45},{direction:'url'},{result:'constructor'},
      {result:'hidden item key'},{seen:1e16},{lastAt:'today'},{checked:null}])
    assert.equal(usageView(stats,{...usage,...field}),undefined);
  assert.match(usageView(stats,{...usage,result:'busy'})!.result!,/下载失败/);
});

test('directory state reflects acknowledged publications, not PDF or download counts',()=>{
  const view=usageView(stats,{...usage,indexed:40,downloads:0,downBytes:0,
    coverage:{present:4,total:5,received:0,reported:stats.now}});
  assert.equal(view?.directory?.label,'已是最新');
  assert.equal(view?.directory?.current,true);
  assert.equal(view?.directory?.progress,'40 / 40 条');
  assert.equal(view?.coverage?.percent,80);
  assert.equal(view?.downloaded?.count,'0 份');
  assert.equal(view?.downloaded?.size,'0 B');
});
test('directory details distinguish an unconfirmed cursor, an empty feed, and a lagging device',()=>{
  const none=usageView(stats,{...usage,checked:null,indexed:null})?.directory;
  assert.deepEqual(none,{label:'待同步',progress:'尚未确认',checked:'尚未检查',current:false});
  const empty=usageView({...stats,total:0},{...usage,indexed:0})?.directory;
  assert.equal(empty?.label,'暂无记录');
  assert.equal(empty?.progress,'0 / 0 条');
  for (const indexed of [0,1,39]) {
    const partial=usageView(stats,{...usage,indexed})?.directory;
    assert.equal(partial?.label,'待更新');
    assert.equal(partial?.current,false);
    assert.equal(partial?.progress,indexed+' / 40 条');
    assert.ok(!/\d/.test(partial!.label));
  }
});
test('offline and caught up can coexist, and new publications change the directory state',()=>{
  const record={...usage,seen:stats.now-400000,checked:stats.now-400000,indexed:40};
  const view=usageView(stats,record);
  assert.equal(view?.online,false);
  assert.equal(view?.directory?.label,'已是最新');
  assert.equal(view?.seen,view?.directory?.checked);
  assert.equal(usageView({...stats,total:41},record)?.directory?.label,'待更新');
});
test('do not print malformed counts or infer a directory when the report is missing',()=>{
  for(const indexed of [null,NaN,-1,1.2,Infinity,41,'40'])
    assert.equal(usageView(stats,{...usage,indexed}),undefined);
  for(const total of [null,NaN,-1,1.2,Infinity,'40'])
    assert.equal(usageView({...stats,total},usage),undefined);
  assert.equal(usageView(stats,null)?.directory,undefined);
});

const group={...stats,total:870,papers:{total:415,checked:stats.now-1000,stale:false}};
const record={...usage,indexed:870,coverage:{present:409,total:412,received:0,reported:stats.now-2000}};
test('the same denominator covers offline and online members even if the index has caught up',()=>{
  for(const seen of [stats.now,stats.now-600000]) {
    const u=usageView(group,{...record,seen});
    assert.equal(u?.directory?.current,true);
    assert.equal(u?.coverage?.entries,412);
    assert.equal(u?.coverage?.present,409);
    assert.equal(u?.coverage?.total,415);
    assert.equal(u?.coverage?.missingEntries,3);
    assert.equal(u?.coverage?.missingPDFs,3);
    assert.equal(u?.coverage?.received,0);
    assert.equal(u?.coverage?.percent,98);
    assert.equal(u?.online,seen===stats.now);
  }
  const metadata=usageView(group,{...record,coverage:{...record.coverage,total:415}});
  assert.equal(metadata?.coverage?.missingEntries,0);
  assert.equal(metadata?.coverage?.missingPDFs,6);
  assert.equal(metadata?.coverage?.present,409);
  assert.equal(usageView({...group,papers:{...group.papers,total:416}},record)?.coverage?.total,416);
  assert.equal(usageView(group,{...record,coverage:null})?.coverage,null);
});
test('an old service, a real zero, failed checks and obsolete device counts are distinct',()=>{
  assert.equal(usageView({...stats,total:870},record)?.coverage?.total,412);
  const check=(p:any)=>usageView({...group,papers:p},record);
  for(const p of [null,{}, {...group.papers,checked:stats.now+1},{...group.papers,total:871},
    {...group.papers,total:1.3},{...group.papers,stale:'false'},{total:null,stale:true,checked:null}]) {
    assert.equal(check(p)?.coverage,null);
    assert.equal(check(p)?.report?.present,409);
  }
  assert.equal(check({...group.papers,total:411})?.conflict,true);
  assert.equal(check({...group.papers,total:411})?.coverage,null);
  assert.equal(check({...group.papers,stale:true})?.coverage?.percent,null);
  const empty=usageView({...group,papers:{...group.papers,total:0}},
    {...record,coverage:{present:0,total:0,received:0,reported:stats.now}});
  assert.equal(empty?.coverage?.percent,null);
  assert.equal(empty?.coverage?.total,0);
});
