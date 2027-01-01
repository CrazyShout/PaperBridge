import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { OneDrive } from '../plugin/src/onedrive.ts';
import { Transport } from '../plugin/src/transport.ts';
import { Controller } from '../plugin/src/main.ts';
import { validateConfig } from '../plugin/src/state.ts';

const api = 'https://graph.microsoft.com/v1.0';
const auth = 'https://login.microsoftonline.com/common/oauth2/v2.0';
const uploadUrl = 'https://tenant.sharepoint.com/upload?private=upload';
const downloadUrl = 'https://tenant.sharepoint.com/file?private=download';
const bytes = Buffer.concat([Buffer.from('%PDF-1.7\n'),Buffer.alloc(3400000,25)]);
const digest = b => createHash('sha256').update(b).digest('hex');
const json = (data, status = 200) => Response.json(data, {status});
const identity = { storageNamespace:'od-abcabc', groupId:'123', attachmentKey:'ATTACH01' };
const pin = {sha256:digest(bytes),sizeBytes:bytes.length,parentItemKey:'PARENT01'};
const config = () => ({
  schemaVersion:1, profileId:randomUUID(), expectedUserId:'7', dataDir:'/pilot', storageNamespace:identity.storageNamespace,
  groupIds:['123'], maxBytes:64000000, standardHashes:{}, autoUpload:false,
  oneDrive:{clientId:randomUUID(),tenant:'common',papers:{ATTACH01:pin}},
});
const makeItem = () => ({
  libraryID:2, key:'ATTACH01', id:11, synced:true, version:1, parentItem:{key:pin.parentItemKey},
  isPDFAttachment:()=>true,isStoredFileAttachment:()=>true,library:{libraryType:'group',editable:true,filesEditable:true},
  _updateAttachmentStates() {},
});
const folder = {name:'PaperBridge-od-abcabc',id:'ABC!1',folder:{},parentReference:{driveId:'b!test'}};
const file = {name:'123-ATTACH01.pdf',id:'ABC!2',size:bytes.length,file:{},
  parentReference:{id:folder.id,driveId:'b!test'},'@microsoft.graph.downloadUrl':downloadUrl};
const graphRoot = '/drives/b!test/items/ABC!1';

function harness(t, extras={}) {
  const cache = new Map(), logins=[], calls=[], item=makeItem(), c=config();
  const flags = {uid:'7', account:'own!ME', parts:[], content:null, ...extras};
  const h={
    PathUtils:{ join:(...p)=>p.join('/'),parent:p=>p.slice(0,p.lastIndexOf('/')),split:p=>p.split('/') },
    Zotero:{Users:{getCurrentUserID:()=>flags.uid}, Groups:{get:()=>({}), getLibraryIDFromGroupID:()=>2,getGroupIDFromLibraryID:()=>123},
      Prefs:{get:()=>false},getMainWindow:()=>({AbortController,btoa}),Reader:{_readers:[]},
      Items:{getByLibraryAndKeyAsync:async()=>item,exists:()=>true},Notifier:{trigger:async()=>{}},
      File:{pathToFile:p=>({isSymlink:()=>false,diskSpaceAvailable:1e9,clone:()=>({path:p,normalize(){}})})},
      getStorageDirectory:()=>({path:'/pilot'})},
    Components:{classes:{
      '@mozilla.org/login-manager/loginInfo;1':{createInstance:()=>({init(origin,_,realm,username,password){Object.assign(this,{origin,httpRealm:realm,username,password});}})},
      '@mozilla.org/security/hash;1':{createInstance:()=>{const h=createHash('sha256');return {init(){},update:b=>h.update(b),finish:()=>h.digest('latin1')};}},
    },interfaces:{}},
    Services:{uuid:{generateUUID:()=>'{'+randomUUID()+'}'},logins:{
      findLogins(origin,_,realm){assert.equal(origin,'chrome://paperbridge');assert.equal(realm,'PaperBridge OneDrive v1');return logins;},
      async addLoginAsync(login){logins.push(login);},modifyLogin(old,entry){logins[logins.indexOf(old)]=entry;},
    }},
    IOUtils:{
      async exists(p){return cache.has(p);},async readJSON(p){return JSON.parse(cache.get(p));},
      async writeUTF8(p,s,opts){if(opts.mode==='create')assert.ok(!cache.has(p));cache.set(p,s);},
      async read(p,{offset,maxBytes}){return cache.get(p).subarray(offset,offset+maxBytes);},
      async write(p,b,opts){cache.set(p,opts.mode==='append'?Buffer.concat([cache.get(p),b]):Buffer.from(b));},
      async remove(p){cache.delete(p);},async stat(p){return {size:cache.get(p).length,type:'regular',lastModified:100};},
      async makeDirectory(){},async move(a,b){assert.ok(!cache.has(b));cache.set(b,cache.get(a));cache.delete(a);},
      async copy(a,b){cache.set(b,cache.get(a));},
    },
    setTimeout(fn,ms){return ms<90000?setImmediate(fn):setTimeout(fn,ms).unref();},
    clearTimeout(timer){clearTimeout(timer);clearImmediate(timer);},
  };
  const orig=globalThis.fetch;
  globalThis.fetch=async(url,opt)=>{
    calls.push(url);
    assert.equal(opt.credentials,'omit'); assert.equal(opt.redirect,'error');
    if(url===auth+'/devicecode') {
      assert.match(opt.body,/Files.ReadWrite/);assert.ok(!opt.body.includes('client_secret'));
      return json({device_code:'test-device',user_code:'TST123',expires_in:900,interval:5});
    }
    if(url===auth+'/token') {
      if (flags.decline) return json({error:'authorization_declined'},400);
      if (flags.pending) { flags.pending=false;return json({error:'authorization_pending'},400); }
      return json({access_token:'synthetic-access',refresh_token:'synthetic-refresh',expires_in:3600,token_type:'Bearer'});
    }
    if(url.startsWith(api+'/')){
      assert.equal(opt.headers.Authorization,'Bearer synthetic-access');
      const path=url.slice(api.length).split('?')[0];
      if(path==='/me/drive')return json({id:flags.account});
      if(path.startsWith('/shares/'))return json(flags.share??folder);
      if(path==='/me/drive/root:/'+folder.name)return json({},404);
      if(path==='/me/drive/root/children') {
        assert.equal(JSON.parse(opt.body)['@microsoft.graph.conflictBehavior'],'fail');
        return json(folder,201);
      }
      if(path===graphRoot)return json(folder);
      if(path===graphRoot+':/'+file.name){
        if(flags.forbidden)return json({},403);
        if(flags.unauthorized){flags.unauthorized=false;return json({},401);}
        return flags.content?json(flags.remote??file):json({},404);
      }
      if(path===graphRoot+':/'+file.name+':/createUploadSession'){
        assert.equal(JSON.parse(opt.body).item['@microsoft.graph.conflictBehavior'],'fail');
        if(flags.conflict)return json({},409);
        return json({uploadUrl:flags.uploadUrl??uploadUrl});
      }
    }
    assert.equal(opt.headers?.Authorization,undefined);
    if(url===uploadUrl){
      const start=Buffer.concat(flags.parts).length, end=start+opt.body.length;
      assert.equal(opt.headers['Content-Range'],'bytes '+start+'-'+(end-1)+'/'+bytes.length);
      flags.parts.push(opt.body);
      if(flags.switched)flags.uid='9';
      if(end<bytes.length)return json({nextExpectedRanges:[end+'-']},202);
      flags.content=Buffer.concat(flags.parts);
      return json(file,201);
    }
    if(url===downloadUrl){
      const data=Buffer.from(flags.content);
      if(flags.corrupt)data[100]^=1;
      return new Response(data,{headers:{'Content-Length':String(data.length)}});
    }
    assert.fail('unexpected destination');
  };
  t.after(()=>{globalThis.fetch=orig;});
  const client=new Controller(h,c,{schemaVersion:1,profileId:c.profileId,userId:'7',tasks:{},manifests:{},conflicts:{}});
  client.files.attachmentPath=async()=>'/pilot/files/local.pdf';
  const drive=client.transport;
  assert.ok(drive instanceof OneDrive);
  const connect=async link=>{await drive.login(code=>assert.equal(code,'TST123'));await drive.bind(link);};
  return {cache,client,item,h,c,drive,flags,logins,calls,connect};
}

test('strict direct configuration cannot fall back to the private server or escape the paper list',async t=>{
  const f=harness(t);
  assert.throws(()=>new Transport(f.h,f.c),/loopback/);
  for(const change of [{endpoint:'http://127.0.0.1:1234'},{sessionToken:'x'},{groupIds:['123','456']},
    {oneDrive:null},{oneDrive:{...f.c.oneDrive,tenant:'../'}},{oneDrive:{...f.c.oneDrive,papers:{}}},
    {oneDrive:{...f.c.oneDrive,papers:{ATTACH01:{...pin,sha256:'x'}}}}]){
    assert.throws(()=>validateConfig({...f.c,...change},f.c.dataDir),/invalid_config/);
  }
  assert.equal(f.client.managed({...f.item,key:'ATTACH02'}),false);
  await assert.rejects(f.drive.manifest({...identity,groupId:'999'}),/permission_denied/);
  await assert.rejects(f.drive.manifest({...identity,attachmentKey:'ATTACH02'}),/permission_denied/);
  assert.equal(f.calls.length,0);
});

test('independent Graph upload, chunk ranges, verified readback and cold recipient download',async t=>{
  const f=harness(t,{pending:true});
  await f.connect();
  f.cache.set('/pilot/files/local.pdf',bytes);
  await f.client.publish(f.item);
  assert.equal(f.flags.parts.length,2);
  assert.equal(digest(f.flags.content),pin.sha256);
  assert.equal(f.drive.counters.readbacks,1);
  f.cache.delete('/pilot/files/local.pdf');
  await f.client.ensure(f.item);
  assert.equal(f.drive.counters.downloaded,1);
  assert.equal(digest(f.cache.get('/pilot/files/local.pdf')),pin.sha256);
  const count=f.calls.length;
  await f.client.ensure(f.item);
  assert.equal(f.calls.length,count);
  assert.ok(!f.calls.some(u=>/127\.|localhost|openlist|zotero\.org/.test(u)));
  assert.ok(!/synthetic-refresh|synthetic-access|private=/.test(JSON.stringify([...f.cache.values()].filter(s=>typeof s==='string'))+f.client.statusText()));
  assert.equal(f.logins.length,1);
  await f.client.stop();
});

test('one-time invite joins the same remote folder without persisting the sharing URL',async t=>{
  const f=harness(t,{content:bytes});
  await f.connect('https://1drv.ms/f/synthetic-join');
  assert.ok(f.calls.some(url=>url.startsWith(api+'/shares/u!')));
  assert.ok(![...f.cache.values()].join('').includes('synthetic-join'));
  await assert.rejects(f.drive.bind(),/drive_bound/);
  const newClient=new OneDrive(f.h,f.c);
  await newClient.validateConnection();
  assert.equal(newClient.connected,true);
  assert.equal(f.logins.length,1);
  f.flags.account='different!drive';
  await assert.rejects(new OneDrive(f.h,f.c).validateConnection(),/account_changed/);
});

test('invalid sharing targets, foreign folders and private hosts are rejected',async t=>{
  const f=harness(t,{share:{...folder,name:'foreign'}});
  await f.drive.login(()=>{});
  for(const url of ['http://1drv.ms/bad','https://1drv.ms.example.org/a','https://x@tenant.sharepoint.com/f','https://127.0.0.1/test']){
    await assert.rejects(f.drive.bind(url),/drive_url/);
  }
  await assert.rejects(f.drive.bind('https://1drv.ms/f/another'),/drive_folder/);
  assert.equal(f.drive.connected,false);
});

test('a cancelled device grant never creates a login',async t=>{
  const f=harness(t,{decline:true});
  await assert.rejects(f.drive.login(()=>{}),/needs_auth/);
  assert.equal(f.logins.length,0);
});

test('unsafe preauthenticated URLs never receive upload or download traffic',async t=>{
  const f=harness(t,{uploadUrl:'https://example.org/upload'});
  await f.connect();
  f.cache.set('/pilot/files/local.pdf',bytes);
  await assert.rejects(f.client.publish(f.item),/drive_url/);
  f.flags.content=bytes;
  f.flags.remote={...file,'@microsoft.graph.downloadUrl':'http://tenant.sharepoint.com/get'};
  await assert.rejects(f.drive.manifest(identity),/drive_url/);
  assert.ok(!f.calls.some(url=>url.includes('example.org')));
});

test('account change between chunks prevents a second part and any committed manifest',async t=>{
  const f=harness(t,{switched:true});
  await f.connect();
  f.cache.set('/pilot/files/local.pdf',bytes);
  await assert.rejects(f.client.publish(f.item),/account_changed/);
  assert.equal(f.flags.parts.length,1);
  assert.deepEqual(f.client.state.manifests,{});
});

test('Graph authorization denial stops delivery and expired bearer is renewed only once',async t=>{
  const f=harness(t,{content:bytes,unauthorized:true});
  await f.connect();
  await f.drive.manifest(identity);
  assert.equal(f.calls.filter(url=>url===auth+'/token').length,2);
  f.flags.forbidden=true;
  await assert.rejects(f.drive.manifest(identity),/permission_denied/);
});

test('a concurrent remote winner is never replaced by a blind PUT',async t=>{
  const f=harness(t,{conflict:true});
  await f.connect();
  f.cache.set('/pilot/files/local.pdf',bytes);
  await assert.rejects(f.client.publish(f.item),/content_conflict/);
  assert.equal(f.flags.parts.length,0);
});

test('a preexisting object with the right size but wrong bytes fails full readback',async t=>{
  const f=harness(t,{content:bytes,corrupt:true});
  await f.connect();
  f.cache.set('/pilot/files/local.pdf',bytes);
  await assert.rejects(f.client.publish(f.item),/content_conflict/);
  assert.deepEqual(f.client.state.manifests,{});
  assert.ok(![...f.cache.keys()].some(k=>k.endsWith('.part')));
});

test('the source pin is checked before sending or probing any PDF',async t=>{
  const f=harness(t);
  f.cache.set('/pilot/files/local.pdf',Buffer.from('%PDF-wrong'));
  await assert.rejects(f.client.publish(f.item),/content_conflict/);
  assert.equal(f.calls.length,0);
});
