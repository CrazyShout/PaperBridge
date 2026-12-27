import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { clientVersion, meets as serverMeets, clientSchema, clientPolicy,
  setClientPolicy, resetClientPolicy, requireVersion, deviceRule } from '../service/client-policy.mjs';
import { DatabaseSync } from 'node:sqlite';
import { activeFloor, meets, parseClientPolicy, parseVersionList, releaseChoices, stableVersion,
  updateNotice, versionHeader } from '../plugin/src/client-version.ts';
import { releaseInfo, updateForGroup, verifyPublishedPackage } from '../plugin/src/updates.ts';
import { updateManifest } from '../scripts/updates.mjs';
import { readFileSync } from 'node:fs';

const stable = ['0.19.0','0.19.1','0.19.9','0.19.10','0.20.0','1.0.0','10.2.3','99999.99999.99999'];
const invalid = [undefined,null,false,-1,{},[],['1.2.3'],'1.2','v0.19.2','1.2.3-dev','1.2.3.4',
  '01.2.3','1.02.3','1.2.03',' 1.2.3','1.2.3\n','1.2.3, 1.2.4','1.2.100000','1.2.<x>'];
const at=1700000000000;
const policy={revision:randomUUID(),mode:'required',now:at,minimum:'0.19.5',changedAt:at-1000,enforceAt:at};
test('desktop and service agree on strict, numeric release ordering including two-digit patches',()=>{
  for(const [i,v] of stable.entries()){
    assert.equal(clientVersion(v),v);
    assert.deepEqual(versionHeader(v),{'X-PaperBridge-Version':v});
    for(const [j,w] of stable.entries()){
      assert.equal(meets(v,w),i>=j);assert.equal(serverMeets(v,w),i>=j);
    }
  }
  for(const v of invalid){
    assert.equal(stableVersion(v),false);
    assert.equal(clientVersion(v),'');
    assert.deepEqual(versionHeader(v),{});
    for(const fn of [meets,serverMeets]){
      assert(!fn('1.2.3',v));assert(!fn(v,'0.19.0'));
    }
  }
});
test('desktop parser checks deadlines, distinguishes notification from enforcement and rejects unknown modes',()=>{
  assert.equal(updateNotice(parseClientPolicy(policy),'0.19.5'),undefined);
  assert.deepEqual(updateNotice(parseClientPolicy(policy),'0.19.4'),{minimum:policy.minimum,kind:'required'});
  assert.equal(updateNotice(parseClientPolicy({...policy,now:at-1}),'0.19.4').kind,'scheduled');
  assert.equal(updateNotice(parseClientPolicy({...policy,mode:'warn',enforceAt:0}),'0.19.4').kind,'warn');
  for(const d of [{mode:'install'},{changedAt:0},{enforceAt:-1},{now:null},{revision:'initial'},
    {revision:4},{mode:'warn'},{enforceAt:at+8*86400000},{minimum:'0.18.0'},{minimum:'<test>'}])
    assert.throws(()=>parseClientPolicy({...policy,...d}),/invalid_client_policy/);
  assert.throws(()=>parseVersionList({revision:policy.revision,now:at,rules:[policy,policy]}),/invalid_client_policy/);
  assert.throws(()=>parseVersionList({revision:'initial',now:at,rules:[policy]}),/invalid_client_policy/);
  assert.throws(()=>parseVersionList({revision:policy.revision,now:at,rules:Array(65).fill(policy)}),/invalid_client_policy/);
  const future={...policy,minimum:'0.19.10',enforceAt:at+1000};
  const reminder={...policy,minimum:'0.19.12',mode:'warn',enforceAt:0};
  const list=parseVersionList({revision:policy.revision,now:at,rules:[policy,future,reminder]});
  assert.equal(activeFloor(list.rules,at),'0.19.5');
  assert.equal(activeFloor(list.rules,at+1000),'0.19.10');
  assert.deepEqual(releaseChoices('0.19.12',list.rules,['0.19.0','0.19.2','0.20.0',null,'3.4.5-any']),
    ['0.19.12','0.19.10','0.19.5','0.19.2','0.19.0']);
});
function fixture(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE invitations(id TEXT PRIMARY KEY, revoked INTEGER,device TEXT)');
  clientSchema(db);
  const config={membership:{siteId:randomUUID(),groupId:'123'}};
  return {db,config};
}
test('one bounded policy row per site/group; offline reset handles damaged data without reviving stale editors',t=>{
  const {db,config}=fixture(t);
  const set=(i,revision,mode='required')=>setClientPolicy(db,config,
    {revision,mode,minimum:'0.19.'+i,graceHours:0},'0.20.0',at);
  let revision='initial';
  for(let i=0;i<64;i++) revision=set(i,revision).revision;
  assert.equal(db.prepare('SELECT count(*) n FROM client_policy').get().n,1);
  assert.throws(()=>set(64,revision),/client_policy_limit/);
  const revised=set(63,revision,'off');
  assert.equal(revised.rules.length,63);
  assert.throws(()=>requireVersion(db,config,''),e=>e.minimum==='0.19.62');
  for(const sibling of [{siteId:randomUUID()},{groupId:'456'}])
    requireVersion(db,{membership:{...config.membership,...sibling}},'');
  const otherDevice={groups:['456'],issuer:'123'};
  deviceRule(db,config,otherDevice,undefined)();
  db.exec("UPDATE client_policy SET rules='not-json'");
  assert.throws(()=>requireVersion(db,config,'0.19.90'),/invalid_client_policy/);
  const reset=resetClientPolicy(db,config);
  assert.ok(reset.revision!=='initial');
  requireVersion(db,config,'');
  assert.throws(()=>set(0,'initial'),/client_policy_changed/);
  assert.equal(clientPolicy(db,config,undefined).mode,'off');
  assert.equal(parseVersionList(reset).rules.length,0);
});
const id='paperbridge@local.research';
const manifest=JSON.parse(readFileSync(new URL('../plugin/manifest.json',import.meta.url)));
const channel=manifest.applications.zotero.update_url;
const base='https://github.com/CrazyShout/PaperBridge/releases/download/v0.19.1/';
function updater(t,opt={}){
  const events=[];
  const feed=updateManifest({...manifest,version:'0.19.1'},Buffer.from('fixture'));
  const entry=feed.addons[id].updates[0];
  if(opt.tweak)opt.tweak(entry);
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  let active=true;
  globalThis.fetch=async(url,opts)=>{
    events.push('feed');
    assert.equal(url,base+'updates.json');
    assert.equal(opts.credentials,'omit');assert.equal(opts.referrerPolicy,'no-referrer');
    assert.equal(opts.headers,undefined);
    if (opt.fetchError)throw Error('unexpected server response');
    const res=new Response(opt.large?'x'.repeat(16400):JSON.stringify(feed),{status:opt.status??200});
    Object.defineProperty(res,'url',{value:opt.url ?? 'https://release-assets.githubusercontent.com/public'});
    return res;
  };
  const addon={id,updateURL:channel,version:'0.19.0',isActive:true,type:'extension'};
  const manager={
    updateEnabled:true,checkUpdateSecurity:true,
    getAddonByID:async key=>{assert.equal(key,id);return addon;},
    getInstallForURL:async(url,opts)=>{
      events.push('install-request');
      assert.equal(url,base+'PaperBridge-0.19.1.xpi');
      assert.equal(opts.hash,entry.update_hash);
      const install={
        sourceURI:{spec:url},
        install:async()=>{
          events.push('download');
          if(opt.cancel)active=false;
          const replacement={id,type:addon.type,isCompatible:true,updateURL:channel,version:opts.version,
            appDisabled:false,...opt.replacement};
          await opts.promptHandler({existingAddon:addon,addon:replacement,install});
          events.push('installed');
        },
      };
      return install;
    },
  };
  const h={pluginVersion:'0.19.0',Services:{appinfo:{OS:'Darwin',appBuildID:'20261216160235'}},
    setTimeout,clearTimeout,Zotero:{version:'10.0.11',getMainWindow:()=>({AbortController,crypto:globalThis.crypto,Uint8Array})},
    ChromeUtils:{importESModule:()=>({AddonManager:manager})}};
  return {h,events,addon,manager,run:(v='0.19.1')=>updateForGroup(h,{},{
    minimum:v,kind:'required',url:'https://untrusted.invalid/test.xpi'},()=>active)};
}
test('upgrade button targets the tagged compatible release, never an address supplied by a group',async t=>{
  const a=updater(t);
  const messages=await Promise.all([a.run(),a.run()]);
  assert.match(messages[0],/等待 Zotero/);
  assert.match(messages[1],/正在进行/);
  assert.deepEqual(a.events,['feed','install-request','download','installed']);
});
test('malformed targets, older releases, unknown host builds and disabled updates do not install',async t=>{
  const a=updater(t);
  for(const v of ['0.18.0','0.19.0','https://invalid.example','0.19.2?test'])await a.run(v);
  a.h.Services.appinfo.appBuildID='unreviewed';
  await a.run();
  a.h.Services.appinfo.appBuildID='20261216160235';
  a.manager.updateEnabled=false;await a.run();
  a.manager.updateEnabled=true;a.addon.updateURL='https://other.invalid/updates.json';await a.run();
  a.addon.updateURL=channel;a.manager.checkUpdateSecurity=false;await a.run();
  assert.deepEqual(a.events,[]);
});
for(const [name,input]of Object.entries({
  'mismatched URL':{tweak:m=>m.update_link='https://example.org/release.xpi'},
  'malformed digest':{tweak:m=>m.update_hash='sha1:no'},
  'wrong host bounds':{tweak:m=>m.applications.zotero.strict_max_version='*'},
  'wrong version':{tweak:m=>m.version='0.19.2'},
  'untrusted redirect':{url:'https://github.com.other.invalid/update'},
  'large metadata':{large:true}, 'unavailable feed':{status:404}, 'offline':{fetchError:true},
}))test('release check refuses '+name,async t=>{
  const a=updater(t,input);
  await assert.rejects(releaseInfo(a.h,'0.19.1'));
  await a.run();assert.deepEqual(a.events,['feed','feed']);
});
for (const [name,input]of Object.entries({
  'different extension':{replacement:{id:'unrelated@example.org'}},'different version':{replacement:{version:'0.19.9'}},
  'incompatible release':{replacement:{isCompatible:false}},'new channel':{replacement:{updateURL:'https://other.invalid/'}},
  'policy withdrawn or account changed':{cancel:true},
}))test('native installer rejects '+name,async t=>{
  const a=updater(t,input);
  assert.match(await a.run(),/未能完成更新/);
  assert.deepEqual(a.events,['feed','install-request','download']);
});

for(const [name,options] of Object.entries({
  good:{body:'fixture'}, missing:{status:404}, truncated:{body:'fixt'}, empty:{body:''},
  redirected:{url:'https://example.org/swap'}, oversize:{headers:{'Content-Length':String(8*1024*1024+1)}},
  streamed:{body:new Uint8Array(8*1024*1024+1)},
})) test('owner verifies the tagged asset before saving a requirement: '+name,async t=>{
  const {h,events}=updater(t);
  const metadata=globalThis.fetch;
  globalThis.fetch=async (url,opts)=>{
    if(url===base+'updates.json') return metadata(url,opts);
    assert.equal(url,base+'PaperBridge-0.19.1.xpi');
    assert.equal(opts.credentials,'omit');
    assert.equal(opts.referrerPolicy,'no-referrer');
    assert.equal(opts.headers,undefined);
    const res=new Response(options.body??'fixture',{status:options.status??200,headers:options.headers});
    Object.defineProperty(res,'url',{value:options.url??'https://release-assets.githubusercontent.com/package'});
    events.push('verify');
    return res;
  };
  const verify=verifyPublishedPackage(h,'0.19.1');
  if(name==='good')await verify;
  else await assert.rejects(verify,/asset/);
  assert.deepEqual(events,['feed','verify']);
});
