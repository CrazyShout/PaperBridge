import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { lastCheck, recordCheck, updateHeader, healthLabel, reminderLabel, reminderText,
  automaticMode, managerFailure, installFailure } from '../plugin/src/update-health.ts';
import { startUpdateChecks, checkVersion } from '../plugin/src/updates.ts';
import { readHealth } from '../service/update-health.mjs';
import { updateManifest } from '../scripts/updates.mjs';
const m=JSON.parse(readFileSync(new URL('../plugin/manifest.json',import.meta.url)));
const {id,update_url:channel}=m.applications.zotero;
const flush=()=>new Promise(resolve=>setImmediate(resolve));
const key='extensions.paperbridge.updateCheck.v1';

function fixture(t,o={}) {
  const timers=new Map(), listeners=new Set(), events=[], prefs=o.prefs ?? new Map();
  const addon={id,version:m.version,isActive:true,updateURL:channel,type:'extension'};
  const manager={
    updateEnabled:o.enabled!==false,checkUpdateSecurity:true,automatic:o.automatic!==false,
    shouldAutoUpdate:a=>a===addon && manager.automatic,
    getAddonByID:async name=>{assert.equal(name,id);return addon;},
    addInstallListener(l){listeners.add(l);},removeInstallListener(l){listeners.delete(l);},
    getAllInstalls:async()=>o.active ? [{existingAddon:addon}] : [],
    getInstallForURL:async(url,opts)=>{
      events.push('prepare');
      if (opts.hash!==feed.update_hash || opts.isUserRequestedUpdate!==false) throw Error('wrong installer');
      return {sourceURI:{spec:url},error:o.installError,install:async function(){
        events.push('download');
        if (this.error) throw Error('private network response');
        if (o.optOut) manager.automatic=false;
        const replacement={...addon,isCompatible:true,version:opts.version,...o.replace};
        await opts.promptHandler({install:this,existingAddon:addon,addon:replacement});
        events.push('installed');
      }};
    },
  };
  const prefsAPI={
    getStringPref:(name,d)=>prefs.get(name)??d,
    setStringPref(name,value){assert.equal(name,key);prefs.set(name,value);},
  };
  const h={
    pluginVersion:m.version,
    Zotero:{version:o.host ?? '10.0.11',getMainWindow:()=>({AbortController}),uiReadyPromise:o.ready},
    Services:{prefs:prefsAPI,appinfo:{OS:o.os ?? 'Darwin',appBuildID:o.build ?? '20261216160235'},io:{offline:!!o.offline}},
    setTimeout:(fn,ms)=>{timers.set(ms,fn);return ms;},clearTimeout:ms=>timers.delete(ms),
    ChromeUtils:{importESModule:()=>({AddonManager:manager})},
  };
  const raw=updateManifest({...m,version:o.offer||m.version},Buffer.from('public fixture'));
  const feed=raw.addons[id].updates[0];
  if(o.change)o.change(feed);
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async(url,opt)=>{
    events.push('feed');
    assert.equal(url,channel);assert.equal(opt.credentials,'omit');assert.equal(opt.referrerPolicy,'no-referrer');
    assert.equal(opt.headers,undefined);
    if(o.wait) return new Promise((_,reject)=>opt.signal.addEventListener('abort',()=>reject(Error('private details'))));
    if(o.reject)throw Error('do not log this private URL');
    const res=new Response(o.body??JSON.stringify(raw),{status:o.status??200});
    Object.defineProperty(res,'url',{value:o.redirect??'https://release-assets.githubusercontent.com/fixture'});
    return res;
  };
  const run=async()=>{
    const stop=startUpdateChecks(h,()=>!o.busy);
    await flush();
    assert.deepEqual(events,[]);
    timers.get(5000)?.();
    await flush();
    return stop;
  };
  return {h,addon,manager,prefs,events,listeners,timers,run,
    header:()=>updateHeader(h)['X-PaperBridge-Update']};
}
test('waits for the UI, shares a registration and respects a once-a-day check across reloads',async t=>{
  const barrier=Promise.withResolvers(), f=fixture(t,{ready:barrier.promise});
  const stop=startUpdateChecks(f.h);
  assert.equal(startUpdateChecks(f.h),stop);
  await flush();assert.equal(f.timers.size,0);
  barrier.resolve();await flush();assert.equal(f.listeners.size,1);
  assert.equal(f.header(),'on|0|never|');
  f.timers.get(5000)();f.timers.get(5000)();await flush();
  assert.deepEqual(f.events,['feed']);
  assert.equal(lastCheck(f.h).result,'current');
  const header=f.header();
  stop();assert.equal(f.listeners.size,0);
  const other=fixture(t,{prefs:f.prefs});
  await other.run();assert.deepEqual(other.events,[]);assert.equal(other.header(),header);
  const old=JSON.parse(f.prefs.get(key));old.checkedAt-=86400000;
  f.prefs.set(key,JSON.stringify(old));
  const next=fixture(t,{prefs:f.prefs});
  await next.run();assert.deepEqual(next.events,['feed']);
});
test('opt-outs and native pending installs apply without changing any user setting',async t=>{
  for (const o of [{enabled:false},{automatic:false},{busy:true},{active:true}]) {
    const f=fixture(t,{offer:'2.0.0',...o});
    await f.run();
    assert.deepEqual(f.events,o.enabled===false?[]:['feed']);
    const mode=o.enabled===false?'global_off':o.automatic===false?'plugin_off':'on';
    assert.equal(automaticMode(f.h),mode);
    assert.equal(readHealth(f.header(),Date.now()).automatic,mode);
    assert.equal(lastCheck(f.h).result,o.enabled===false?'never':'available');
    assert.deepEqual([...f.prefs.keys()],o.enabled===false?[]:[key]);
  }
});
test('both supported Zotero generations can use the shared feed, old releases stay scoped',async t=>{
  for (const [host,os,build] of [
    ['11.0','Darwin','20261221135807'],
    ['11.0.1','WINNT','20261230184442'],
    ['10.0.11','WINNT','20261216210303'],
  ]) {
    const f=fixture(t,{host,os,build,offer:'2.0.0'});
    const stop=await f.run();
    assert.deepEqual(f.events,['feed','prepare','download','installed']);
    stop();
    const legacy=fixture(t,{host,os,build,change:r=>r.applications.zotero.strict_max_version='10.0.11'});
    const finish=await legacy.run();
    assert.equal(lastCheck(legacy.h).result,host==='10.0.11'?'current':'incompatible');
    finish();
  }
});
test('background offer installs only the official, compatible upgrade with consent still enabled',async t=>{
  const f=fixture(t,{offer:'2.0.0'});await f.run();
  assert.deepEqual(f.events,['feed','prepare','download','installed']);
  for (const o of [{optOut:true},{replace:{id:'other'}},{replace:{version:'3.0.0'}},
      {replace:{updateURL:'https://invalid.invalid/'}},{replace:{isCompatible:false}}]) {
    const bad=fixture(t,{offer:'2.0.0',...o});await bad.run();
    assert.deepEqual(bad.events,['feed','prepare','download']);
    assert(!bad.header().includes('other'));
  }
});
test('network, compatibility and security errors report only a fixed, localized reason',async t=>{
  for (const [expected,o] of [
    ['timeout',{wait:true}],['offline',{offline:true}],['network',{reject:true}],['http',{status:503}],
    ['invalid',{body:'secret string'}],['invalid',{body:'x'.repeat(16385)}],
    ['invalid',{redirect:'https://unexpected.invalid/download'}],
    ['invalid',{change:f=>f.update_hash='sha256:bad'}],['invalid',{change:f=>f.update_link+='?other'}],
    ['incompatible',{change:f=>f.applications.zotero.strict_max_version='*'}],
    ['hash',{installError:-2,offer:'2.0.0'}],['download',{installError:-1,offer:'2.0.0'}],
    ['install',{installError:-4,offer:'2.0.0'}],
  ]){
    const f=fixture(t,o);await f.run();
    if(o.wait){f.timers.get(20000)();await flush();}
    const raw=f.header();
    assert.equal(readHealth(raw,Date.now())?.result,expected);
    assert(healthLabel(readHealth(raw,Date.now()),Date.now()).failed);
    assert(!raw.includes('secret') && raw.length<=80);
  }
});
test('shutdown cancels a delayed request and never leaves a live observer or stale success',async t=>{
  const f=fixture(t,{wait:true});
  const stop=await f.run();stop();await flush();
  assert.equal(f.listeners.size,0);assert.equal(f.timers.size,0);assert.equal(f.header(),undefined);
  assert.equal(JSON.parse(f.prefs.get(key)).result,'interrupted');
  const a=fixture(t);
  startUpdateChecks(a.h)();await flush();
  assert.equal(a.timers.size,0);assert.equal(a.listeners.size,0);
});
test('native errors are scoped to PaperBridge and live preferences are read again',async t=>{
  const f=fixture(t);await f.run();
  const listener=[...f.listeners][0];
  listener.onDownloadFailed({existingAddon:{id:'other'},error:-2});
  assert.equal(lastCheck(f.h).result,'current');
  listener.onDownloadFailed({existingAddon:f.addon,error:-2});
  assert.equal(lastCheck(f.h).result,'hash');
  f.manager.automatic=false;
  assert.equal(readHealth(f.header(),Date.now()).automatic,'plugin_off');
  listener.onInstallFailed({existingAddon:f.addon,error:-11});
  assert.equal(lastCheck(f.h).result,'incompatible');
});
test('manual check overrides the daily limit and sanitizes failures and late completion',async t=>{
  const f=fixture(t);
  f.manager.UPDATE_STATUS_NO_ERROR=0;
  let listener;
  f.addon.findUpdates=l=>{listener=l;};
  await f.run();
  const pending=checkVersion(f.h);await flush();
  f.timers.get(20000)();assert.match(await pending,/未能确认/);
  listener.onUpdateFinished(f.addon,0);
  assert.equal(lastCheck(f.h).result,'timeout');
  f.addon.findUpdates=l=>l.onUpdateFinished(f.addon,0);
  assert.match(await checkVersion(f.h),/未发现/);
  assert.equal(lastCheck(f.h).result,'current');
});
test('version change reconciles old offers and invalid state is never shown or forwarded',async t=>{
  const prefs=new Map([[key,JSON.stringify({result:'available',checkedAt:Date.now(),offer:m.version})]]);
  const a=fixture(t,{prefs});await a.run();
  assert.equal(lastCheck(a.h).result,'current');assert.deepEqual(a.events,[]);
  for(const v of ['{"unsafe":"url"}','[',JSON.stringify({result:'install',checkedAt:Date.now()+999999,offer:''})]){
    const b=fixture(t,{prefs:new Map([[key,v]])});
    await b.run();assert.deepEqual(b.events,['feed']);assert(!b.header().includes('url'));
  }
  const now=Date.now();
  assert.equal(healthLabel({automatic:'on',checkedAt:now,result:'raw error',offer:''},now),undefined);
  assert.equal(healthLabel({automatic:'constructor',checkedAt:now,result:'current',offer:''},now),undefined);
  assert.equal(reminderLabel({state:'sent',target:m.version,sentAt:now+1,fetchedAt:0},now),undefined);
  assert.equal(reminderText('arbitrary'), '');
  assert.match(reminderText(m.version),/工具 → 插件/);
  for(const why of [-1,-2,-3,-4,-5,-6,-7].map(managerFailure).concat([-1,-2,-3,-4,-11].map(n=>installFailure(n)))) {
    recordCheck(a.h,now,why);
    assert.equal(readHealth(a.header(),now).result,why);
  }
});
