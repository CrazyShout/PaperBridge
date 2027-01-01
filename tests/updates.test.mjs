import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { updateManifest } from '../scripts/updates.mjs';
import { checkVersion, pendingWarning, watchHostUpdates } from '../plugin/src/updates.ts';
const manifest = JSON.parse(await readFile(new URL('../plugin/manifest.json', import.meta.url)));
const id = 'paperbridge@local.research';
const app = manifest.applications.zotero;
const sample = Buffer.from('local fixture');
const next = { appVersion: '12.0', buildID: '20990101000000' };

test('feed binds the shipping extension, stable tag, bytes and reviewed host version', () => {
  const { version } = manifest;
  assert.equal(app.id, id);
  assert.equal(app.update_url, 'https://github.com/CrazyShout/PaperBridge/releases/latest/download/updates.json');
  const feed = updateManifest(manifest, sample);
  assert.deepEqual(Object.keys(feed.addons), [id]);
  assert.deepEqual(feed.addons[id].updates, [{
    version,
    update_link: 'https://github.com/CrazyShout/PaperBridge/releases/download/v' + version + '/PaperBridge-' + version + '.xpi',
    update_hash: 'sha256:' + createHash('sha256').update(sample).digest('hex'),
    applications: {zotero: {strict_min_version:'10.0.11', strict_max_version:'11.*'}},
  }]);
  assert.notDeepEqual(feed, updateManifest(manifest, Buffer.from('changed bytes')));
  for (const change of [{id:'wrong'}, {update_url:'http://invalid.invalid/'}, {strict_max_version:'*'}, {strict_min_version:'7.0'},
    {strict_min_version:'10.0.10'}, {strict_max_version:'11.0.2'}, {strict_max_version:'12.*'}])
    assert.throws(()=>updateManifest({...manifest, applications:{zotero:{...app,...change}}},sample));
  assert.throws(()=>updateManifest({...manifest,version:'0.12.1-dev'},sample));
  assert.throws(()=>updateManifest(manifest, Buffer.alloc(0)));
});

function fixture({ available, status=0, automatic=true, ready=null }={}) {
  const events=new Map(), notices=[];
  const addon={
    version:manifest.version, isActive:true,
    findUpdates(listener,reason){
      assert.equal(reason,1);
      if(available) listener.onUpdateAvailable(addon,{version:available,install(){assert.fail('check must not install')}});
      listener.onUpdateFinished(addon,status);
    }
  };
  const manager={
    UPDATE_STATUS_NO_ERROR:0, UPDATE_WHEN_USER_REQUESTED:1, updateEnabled:true,
    getAddonByID:async name=>{assert.equal(name,id);return addon},
    shouldAutoUpdate:a=>a===addon&&automatic,
  };
  const h={
    pluginVersion:manifest.version, setTimeout,clearTimeout,
    Zotero:{version:'10.0.11',ProgressWindow:class {
      changeHeadline(){} addDescription(m){notices.push(m)} show(){} startCloseTimer(){}
    }},
    Services:{appinfo:{OS:'Darwin',appBuildID:'20261216160235'},obs:{
      addObserver:(o,k)=>events.set(k,o),removeObserver:(o,k)=>{assert.equal(events.get(k),o);events.delete(k)},
    }},
    Components:{classes:{'@mozilla.org/updates/update-manager;1':{getService:()=>({getReadyUpdate:async()=>ready})}},interfaces:{}},
    ChromeUtils:{importESModule:()=>({AddonManager:manager})}
  };
  return {h,manager,events,notices};
}
test('on-demand result shows the user policy and a compatible offer without installing',async()=>{
  const {h,manager}=fixture({available:'0.12.2'});
  assert.match(await checkVersion(h),/已启用[\s\S]*发现兼容版 0\.12\.2/);
  manager.updateEnabled=false;
  assert.match(await checkVersion(h),/未启用/);
  assert.match(await checkVersion(fixture({automatic:false}).h),/未启用[\s\S]*未发现/);
});
test('diagnostics distinguish compatible later builds, untested majors and restricted mode',async()=>{
  const {h}=fixture();
  h.Zotero.version='11.2.1';
  h.Services.appinfo.appBuildID='20270301010000';
  assert.match(await checkVersion(h),/接口检查通过.*尚未实测/);
  assert.equal(pendingWarning('Darwin',{appVersion:'11.2.2',buildID:'20270411223719'}),'');
  assert.match(pendingWarning('Darwin',{appVersion:'12.0',buildID:'20270411223719'}),/工具 → 插件/);
  h.Zotero.version='12.0';
  await assert.rejects(checkVersion(h), /unsupported_build/);
  assert.match(await checkVersion(h,'兼容性受限'),/兼容性受限[\s\S]*本次检查/);
});
test('an update failure cannot look like a successful check',async()=>{
  for(const input of [{status:-2},{status:-1,available:'0.12.2'},{available:'<not-a-version>'}]){
    const text=await checkVersion(fixture(input).h);
    assert.match(text,/未能确认/);
    assert.doesNotMatch(text,/本次检查未发现|<not-a-version>/);
  }
});
test('unverified system builds are rejected before network access',async()=>{
  const {h}=fixture();h.Services.appinfo.appBuildID='unknown';
  h.ChromeUtils.importESModule=()=>assert.fail('no network');
  await assert.rejects(checkVersion(h),/unsupported_build/);
  assert.equal(pendingWarning('WINNT',{appVersion:'11.1.9',buildID:'20270301123234'}),'');
  assert.equal(pendingWarning('Darwin',{appVersion:'10.0.11',buildID:'20261216160235'}),'');
  assert.match(pendingWarning('WINNT',{appVersion:'10.0.11',buildID:'20261216160235'}),/可能停用/);
});
test('warn once about a pending Zotero upgrade and detach observers',async()=>{
  const {h,events,notices}=fixture({ready:next});
  const stop=watchHostUpdates(h);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(notices.length,1);
  assert.match(notices[0],/12\.0/);
  assert.match(await checkVersion(h),/重启后可能停用/);
  for(const o of events.values())o.observe(next);
  assert.equal(notices.length,1);
  stop();assert.equal(events.size,0);
});
test('shutdown removes update observers before a late result', async()=>{
  const {h,events,notices}=fixture({ready:next});
  const stop=watchHostUpdates(h);assert.equal(events.size,2);
  stop();await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(notices,[]);
});
