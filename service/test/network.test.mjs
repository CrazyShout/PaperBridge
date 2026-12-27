// UNIT TEST network mocks only: no claim of real Zotero membership or Baidu acceptance.
import test from 'node:test';import assert from 'node:assert/strict';import { createHash } from 'node:crypto';
const authmod=await import('../zotero.mjs').catch(()=>null), cloudmod=await import('../openlist.mjs').catch(()=>null);
test('network security modules exist',()=>{assert.ok(authmod,'official authority module required');assert.ok(cloudmod,'OpenList backend required');});
const usable={skip:!authmod||!cloudmod};
const group={id:123,data:{id:123,type:'Private',owner:7,admins:[],members:[8],libraryEditing:'members',fileEditing:'members'}};
const current={userID:7,access:{groups:{123:{library:true,write:true}}}};
const attachment={key:'ABCDEFGH',data:{key:'ABCDEFGH',itemType:'attachment',linkMode:'imported_file',contentType:'application/pdf',parentItem:'ZXCVBNML'}};
function mockAuth(override={}) {const state={now:0,calls:0,down:false,...override};return {state,fetch:async(url,opts)=>{
 state.calls++;assert.equal(new URL(url).origin,'https://api.zotero.org');assert.equal(opts.redirect,'error');assert.equal(opts.headers['Zotero-API-Key'],'dedicated-key');
 if(state.down)throw Error('secret upstream private information'); const p=new URL(url).pathname;
 return Response.json(p==='/keys/current'?state.current||current:p==='/groups/123'?state.group||group:state.attachment||attachment);
 }};}
test('official membership/key scope and attachment checks permit true owner and current imported PDF',usable,async()=>{
 const m=mockAuth();const a=new authmod.ZoteroAuthority({groups:['123']},{fetch:m.fetch,now:()=>m.state.now});
 assert.deepEqual(await a.inspect('dedicated-key','123','ABCDEFGH',true,'ZXCVBNML'),{userId:'7',write:true});
});
test('read cache expires at <=60 seconds and expired unavailable authorization fails closed',usable,async()=>{
 const m=mockAuth();const a=new authmod.ZoteroAuthority({groups:['123']},{fetch:m.fetch,now:()=>m.state.now});
 await a.inspect('dedicated-key','123','ABCDEFGH',false);const count=m.state.calls;m.state.down=true;m.state.now=59000;
 await a.inspect('dedicated-key','123','ABCDEFGH',false);assert.equal(m.state.calls,count);
 m.state.now=60000;await assert.rejects(a.inspect('dedicated-key','123','ABCDEFGH',false),/authorization_unavailable/);
 await assert.rejects(a.inspect('dedicated-key','123','ABCDEFGH',true),/authorization_unavailable/);
});
for(const [name,override] of [
 ['nonmember',{group:{...group,data:{...group.data,owner:99}}}],
 ['key without library',{current:{...current,access:{groups:{123:{write:true}}}}}],
 ['key without write',{current:{...current,access:{groups:{123:{library:true}}}}}],
 ['read only policy',{group:{...group,data:{...group.data,owner:99,members:[7],libraryEditing:'admins'}}}],
 ['file editing disabled',{group:{...group,data:{...group.data,fileEditing:'none'}}}],
 ['deleted attachment',{attachment:{...attachment,data:{...attachment.data,deleted:1}}}],
 ['non attachment',{attachment:{...attachment,data:{...attachment.data,itemType:'book'}}}],
 ['wrong parent',{attachment:{...attachment,data:{...attachment.data,parentItem:'QWERTYUI'}}}],
 ['public group',{group:{...group,data:{...group.data,type:'PublicOpen'}}}],
]) test(`official authorization rejects ${name}`,usable,async()=>{
 const m=mockAuth(override);const a=new authmod.ZoteroAuthority({groups:['123']},{fetch:m.fetch});await assert.rejects(a.inspect('dedicated-key','123','ABCDEFGH',true,'ZXCVBNML'));
});
test('official redirect is rejected without second credential request and upstream errors are redacted',usable,async()=>{
 let calls=0;const a=new authmod.ZoteroAuthority({groups:['123']},{fetch:async()=>{calls++;return new Response('secret',{status:302,headers:{Location:'https://evil.invalid'}});}});
 await assert.rejects(a.inspect('key','123',null,false),e=>!e.message.includes('secret'));assert.equal(calls,1);
});
const bytes=Buffer.from('%PDF-unit test readback');const sha=createHash('sha256').update(bytes).digest('hex');
function cloudMock(mode='normal') {const state={present:false,put:0,requests:[]};const fetch=async(url,opts)=>{
 const u=new URL(url);state.requests.push({u,opts});assert.equal(u.origin,'http://127.0.0.1:5244');assert.equal(opts.redirect,'error');
 if(u.pathname.startsWith('/p/')){assert.equal(opts.headers.Authorization,'test-token');return new Response(mode==='bad-hash'?Buffer.from('%PDF-wrong'):bytes);}
 const body=opts.body&&typeof opts.body==='string'?JSON.parse(opts.body):{};
 if(u.pathname==='/api/fs/get')return Response.json(state.present?{code:200,data:{raw_url:'https://untrusted.invalid/raw',sign:'SIGNED_VALUE'}}:{code:500,message:'not reliable'});
 if(u.pathname==='/api/fs/list')return Response.json({code:200,data:{content:state.present?[{name:'op.pdf',is_dir:false}]:[]}});
 if(u.pathname==='/api/fs/mkdir')return Response.json({code:200,data:null});
 if(u.pathname==='/api/fs/put'){state.put++;assert.equal(opts.headers.Overwrite,'false');assert.equal(opts.headers['As-Task'],'false');state.present=true;return Response.json(mode==='task'?{code:200,data:{task:{id:'async'}}}:{code:200,data:null});}
 throw Error('unexpected path');};return{state,fetch};}
test('OpenList uses immutable upload and signed same-origin proxy; existing bytes verified before reuse',usable,async()=>{
 const m=cloudMock();const b=new cloudmod.OpenListBackend({openlistOrigin:'http://127.0.0.1:5244',storageNamespace:'unit_test_ns',maxBytes:1024},'test-token',{fetch:m.fetch});
 const object='/paperbridge/unit_test_ns/123/ABCDEFGH/00000000-0000-4000-8000-000000000001/op.pdf';
 await b.ensure(object,bytes,{sha256:sha,sizeBytes:bytes.length});await b.ensure(object,bytes,{sha256:sha,sizeBytes:bytes.length});assert.equal(m.state.put,1);
 assert.ok(m.state.requests.some(x=>x.u.pathname.startsWith('/p/')&&x.u.searchParams.get('sign')==='SIGNED_VALUE'));
});
for(const input of ['https://evil.invalid/foo','/other/unit_test_ns/op.pdf','/paperbridge/unit_test_ns/../other.pdf','/paperbridge/unit_test_ns/%2e%2e/op.pdf','/paperbridge/unit_test_ns/foo?x=1'])test(`OpenList rejects arbitrary path ${input}`,usable,async()=>{
 const m=cloudMock();const b=new cloudmod.OpenListBackend({openlistOrigin:'http://127.0.0.1:5244',storageNamespace:'unit_test_ns'},'test-token',{fetch:m.fetch});await assert.rejects(b.read(input));assert.equal(m.state.requests.length,0);
});
for(const mode of ['bad-hash','task'])test(`OpenList refuses ${mode}`,usable,async()=>{
 const m=cloudMock(mode);const b=new cloudmod.OpenListBackend({openlistOrigin:'http://127.0.0.1:5244',storageNamespace:'unit_test_ns',maxBytes:1024},'test-token',{fetch:m.fetch});await assert.rejects(b.ensure('/paperbridge/unit_test_ns/123/ABCDEFGH/00000000-0000-4000-8000-000000000001/op.pdf',bytes,{sha256:sha,sizeBytes:bytes.length}));
});
test('OpenList code500 plus failed refreshed listing is ambiguous and never uploads',usable,async()=>{
 let put=0;const b=new cloudmod.OpenListBackend({openlistOrigin:'http://127.0.0.1:5244',storageNamespace:'unit_test_ns'},'token',{fetch:async(url)=>{if(url.endsWith('/put'))put++;return Response.json({code:500,message:'secret'});}});
 await assert.rejects(b.ensure('/paperbridge/unit_test_ns/123/ABCDEFGH/00000000-0000-4000-8000-000000000001/op.pdf',bytes,{sha256:sha,sizeBytes:bytes.length}));assert.equal(put,0);
});
test('OpenList rejects cross-origin redirect and never forwards token to target',usable,async()=>{
 let calls=0;const b=new cloudmod.OpenListBackend({openlistOrigin:'http://127.0.0.1:5244',storageNamespace:'unit_test_ns'},'secret',{fetch:async()=>{calls++;return new Response('secret body',{status:302,headers:{Location:'https://evil.invalid'}});}});
 await assert.rejects(b.read('/paperbridge/unit_test_ns/123/ABCDEFGH/00000000-0000-4000-8000-000000000001/op.pdf'),e=>!e.message.includes('secret'));assert.equal(calls,1);
});
test('oversized official response and wrong item identity reject authorization',usable,async()=>{
 const a=new authmod.ZoteroAuthority({groups:['123']},{fetch:async()=>new Response('x'.repeat(1048577))});await assert.rejects(a.inspect('key','123',null,false),/authorization_unavailable/);
 const m=mockAuth({attachment:{...attachment,key:'XXXXXXXX'}});const b=new authmod.ZoteroAuthority({groups:['123']},{fetch:m.fetch});await assert.rejects(b.inspect('dedicated-key','123','ABCDEFGH',true));
});
test('attachment parent omitted permits read but a write requires exact declared parent',usable,async()=>{
 const m=mockAuth();const a=new authmod.ZoteroAuthority({groups:['123']},{fetch:m.fetch});await a.inspect('dedicated-key','123','ABCDEFGH',false);await assert.rejects(a.inspect('dedicated-key','123','ABCDEFGH',true,null));
});
test('downloaded URL PDF attachments are valid stored attachments; linked URL is rejected',usable,async()=>{
 const m=mockAuth({attachment:{...attachment,data:{...attachment.data,linkMode:'imported_url'}}});const a=new authmod.ZoteroAuthority({groups:['123']},{fetch:m.fetch});assert.equal((await a.inspect('dedicated-key','123','ABCDEFGH',true)).userId,'7');
 const n=mockAuth({attachment:{...attachment,data:{...attachment.data,linkMode:'linked_url'}}});const b=new authmod.ZoteroAuthority({groups:['123']},{fetch:n.fetch});await assert.rejects(b.inspect('dedicated-key','123','ABCDEFGH',true));
});
for(const parent of [null,'ZXCVBNML'])test(`known fresh authorization denial invalidates all cached parent/item grants (${parent})`,usable,async()=>{
 const m=mockAuth();let revoked=false,calls=0;const fetch=async(url,options)=>{calls++;if(revoked)return Response.json({error:'revoked'},{status:403});const result=await m.fetch(url,options);if(new URL(url).pathname.endsWith('/ZXCVBNML'))return Response.json({...attachment,key:'ZXCVBNML',data:{...attachment.data,key:'ZXCVBNML'}});return result;};
 const a=new authmod.ZoteroAuthority({groups:['123']},{fetch,now:()=>0});await a.inspect('dedicated-key','123','ABCDEFGH',false);await a.inspect('dedicated-key','123','ZXCVBNML',false);revoked=true;
 await assert.rejects(a.inspect('dedicated-key','123','ABCDEFGH',true,parent));const before=calls;
 await assert.rejects(a.inspect('dedicated-key','123','ABCDEFGH',false));await assert.rejects(a.inspect('dedicated-key','123','ZXCVBNML',false));assert.equal(calls,before+2);
});
test('OpenList accepts explicit successful null content total zero as empty directory',usable,async()=>{
 const m=cloudMock();const fetch=async(url,options)=>new URL(url).pathname==='/api/fs/list'&&!m.state.present?Response.json({code:200,data:{content:null,total:0}}):m.fetch(url,options);
 const b=new cloudmod.OpenListBackend({openlistOrigin:'http://127.0.0.1:5244',storageNamespace:'unit_test_ns',maxBytes:1024},'test-token',{fetch});await b.ensure('/paperbridge/unit_test_ns/123/ABCDEFGH/00000000-0000-4000-8000-000000000001/op.pdf',bytes,{sha256:sha,sizeBytes:bytes.length});assert.equal(m.state.put,1);
});
for(const data of [{content:null},{content:null,total:1},{content:null,total:'0'},null])test(`ambiguous null cloud listing remains fail closed (${JSON.stringify(data)})`,usable,async()=>{
 let puts=0;const fetch=async(url)=>{const endpoint=new URL(url).pathname;if(endpoint==='/api/fs/put')puts++;return Response.json(endpoint==='/api/fs/mkdir'?{code:200}:endpoint==='/api/fs/list'?{code:200,data}:{code:500});};
 const b=new cloudmod.OpenListBackend({openlistOrigin:'http://127.0.0.1:5244',storageNamespace:'unit_test_ns',maxBytes:1024},'test-token',{fetch});await assert.rejects(b.ensure('/paperbridge/unit_test_ns/123/ABCDEFGH/00000000-0000-4000-8000-000000000001/op.pdf',bytes,{sha256:sha,sizeBytes:bytes.length}));assert.equal(puts,0);
});
test('official authority revalidates service grant before each network request',usable,async()=>{
 const m=mockAuth();let active=true,calls=0;const a=new authmod.ZoteroAuthority({groups:['123']},{fetch:async(...args)=>{calls++;const response=await m.fetch(...args);active=false;return response;}});
 await assert.rejects(a.inspect('dedicated-key','123','ABCDEFGH',true,'ZXCVBNML',{beforeNetwork:()=>{if(!active)throw Object.assign(Error('needs_auth'),{status:401});}}),e=>e.status===401);assert.equal(calls,1);
});
test('OpenList revalidates service grant before each network request within ensure',usable,async()=>{
 const m=cloudMock();let active=true,calls=0;const b=new cloudmod.OpenListBackend({openlistOrigin:'http://127.0.0.1:5244',storageNamespace:'unit_test_ns',maxBytes:1024},'test-token',{fetch:async(...args)=>{calls++;const response=await m.fetch(...args);active=false;return response;}});
 await assert.rejects(b.ensure('/paperbridge/unit_test_ns/123/ABCDEFGH/00000000-0000-4000-8000-000000000001/op.pdf',bytes,{sha256:sha,sizeBytes:bytes.length},{beforeNetwork:()=>{if(!active)throw Object.assign(Error('needs_auth'),{status:401});}}),e=>e.status===401);assert.equal(calls,1);
});
for(const kind of ['owner omitted admins','member omitted admins','owner omitted both'])test(`official omitted empty membership fields authorize ${kind}`,usable,async()=>{
 const data={...group.data};delete data.admins;if(kind==='member omitted admins'){data.owner=99;data.members=[7];}if(kind==='owner omitted both')delete data.members;
 const m=mockAuth({group:{...group,data}});const a=new authmod.ZoteroAuthority({groups:['123']},{fetch:m.fetch});assert.deepEqual(await a.inspect('dedicated-key','123','ABCDEFGH',true,'ZXCVBNML'),{userId:'7',write:true});
});
test('omitted membership arrays never confer membership without explicit owner identity',usable,async()=>{
 const data={...group.data,owner:99};delete data.admins;delete data.members;const m=mockAuth({group:{...group,data}});const a=new authmod.ZoteroAuthority({groups:['123']},{fetch:m.fetch});await assert.rejects(a.inspect('dedicated-key','123','ABCDEFGH',true));
});
for(const field of ['admins','members'])for(const value of [null,{},'7',7])test(`malformed optional ${field} field remains rejected (${JSON.stringify(value)})`,usable,async()=>{
 const m=mockAuth({group:{...group,data:{...group.data,[field]:value}}});const a=new authmod.ZoteroAuthority({groups:['123']},{fetch:m.fetch});await assert.rejects(a.inspect('dedicated-key','123','ABCDEFGH',true));
});

test('visible index batches authorize only returned stored PDFs and always recheck after readback',async()=>{
 const m=mockAuth();
 let calls=0, denied=false, omit=false;
 const a=new authmod.ZoteroAuthority({groups:['123']},{fetch:async(url,options)=>{
   calls++;
   if(denied)return Response.json({},{status:403});
   if(new URL(url).search)return Response.json(omit?[]:[attachment]);
   return m.fetch(url,options);
 }});
 const ctx={fresh:true,batch:['ABCDEFGH','MISSING1']};
 const visible=await a.inspect('dedicated-key','123',null,false,undefined,ctx);
 assert.deepEqual([...visible.visible],['ABCDEFGH']);
 assert.equal(calls,3);
 await a.inspect('dedicated-key','123','ABCDEFGH',false);
 assert.equal(calls,3);
 omit=true;
 await a.inspect('dedicated-key','123',null,false,undefined,ctx);
 await a.inspect('dedicated-key','123','ABCDEFGH',false);
 assert.equal(calls,9);
 denied=true;
 await assert.rejects(a.inspect('dedicated-key','123','ABCDEFGH',false,undefined,{fresh:true}),/permission_denied/);
 assert.equal(calls,12);
 await assert.rejects(a.inspect('dedicated-key','123','ABCDEFGH',false),/permission_denied/);
});
test('visible index batches refuse unexpected keys and oversized requests',async()=>{
 const a=new authmod.ZoteroAuthority({groups:['123']},{fetch:async()=>Response.json([attachment])});
 await assert.rejects(a.visible('test','123',['DIFF0001'],{}),/invalid_metadata/);
 await assert.rejects(a.visible('test','123',Array(25).fill('ABCDEFGH'),{}),/invalid_batch/);
 await assert.rejects(a.visible('test','999',['ABCDEFGH'],{}),/invalid_batch/);
});

test('closed membership is opt-in per group and never authorizes by public visibility',usable,async()=>{
 const group2={...group,data:{...group.data,type:'PublicClosed',libraryReading:'members'}};
 const m=mockAuth({group:group2});
 const check=(extra)=>new authmod.ZoteroAuthority({groups:['123'],...extra},{fetch:m.fetch});
 await assert.rejects(check({}).inspect('dedicated-key','123',null,true),/permission_denied/);
 const a=check({closedMembershipGroups:['123']});
 assert.equal((await a.inspect('dedicated-key','123',null,true,undefined,{fresh:true,requireAdmin:true})).write,true);
 for(const overrides of [{owner:6,members:[],libraryReading:'all'},{fileEditing:'none'},{type:'PublicOpen'},{type:'unknown'},{id:1,libraryEditing:'none'}]){
  m.state.group={...group2,data:{...group2.data,...overrides}};
  await assert.rejects(a.inspect('dedicated-key','123',null,false,undefined,{fresh:true}),/permission_denied/);
 }
 m.state.group=group2;
 await assert.rejects(a.inspect('dedicated-key','123',null,false,undefined,{fresh:true,recipient:'9',issuer:'7'}),/permission_denied/);
});
for (const [linkMode,contentType,allowed] of [
  ['imported_url','text/html',true],['embedded_image','image/png',true],
  ['linked_url','text/html',false],['embedded_image','text/html',false],
  ['imported_file','application/x-msdownload',false],
]) test('stored media '+linkMode+' '+contentType,async()=>{
  const item={...attachment,data:{...attachment.data,linkMode,contentType}}
  const m=mockAuth({attachment:item})
  const auth=new authmod.ZoteroAuthority({groups:['123']},{fetch:m.fetch})
  const request=auth.inspect('dedicated-key','123',item.key,true,'ZXCVBNML',{includeMetadata:true})
  if(allowed)assert.equal((await request).metadata.mimeType,contentType)
  else await assert.rejects(request,/attachment_unavailable/)
})

test('one official lookup covers simultaneous handshakes and expires without keeping failures', async () => {
  const callbacks = [];
  let now = 0;
  const lookup = authmod.officialLookup((host, opts, cb) => {
    assert.equal(host, 'api.zotero.org');
    assert.equal(opts.all, true);
    callbacks.push(cb);
  }, () => now);
  const get = (opts={}, host='api.zotero.org') => new Promise((resolve,reject) =>
    lookup(host,opts,(err,value) => err ? reject(err) : resolve(value)));
  const requests = [get(),get({all:true}),get({all:true})];
  assert.equal(callbacks.length,1);
  const address = '192.0.2.2';
  callbacks[0](null,[{address,family:4}]);
  const [first,second,third] = await Promise.all(requests);
  assert.equal(first,address);
  second[0].address='changed';
  assert.equal(third[0].address,address);
  assert.equal(await get(), address);
  await assert.rejects(get({},'untrusted.invalid'),/invalid_official_path/);
  now=30000;
  const again=get();
  callbacks[1](Error('unavailable'));
  await assert.rejects(again,/unavailable/);
  const last=get();
  callbacks[2](null,[{address:'192.0.2.3',family:4}]);
  assert.equal(await last,'192.0.2.3');
});
test('a stalled resolver gets one backup, late completion cannot replace the first valid result', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const pending=[];
  const lookup=authmod.officialLookup((h,o,cb)=>pending.push(cb));
  const read=()=>new Promise((resolve,reject)=>lookup('api.zotero.org',{},(e,r)=>e?reject(e):resolve(r)));
  const jobs=Array.from({length:4},read);
  t.mock.timers.tick(350);
  assert.equal(pending.length,2);
  pending[1](null,[{address:'192.0.2.9',family:4}]);
  pending[0](null,[{address:'192.0.2.8',family:4}]);
  assert.deepEqual(await Promise.all(jobs),Array(4).fill('192.0.2.9'));
  assert.equal(await read(),'192.0.2.9');
});

for (const fault of ['delay','denied','revoked','backoff','saturated','background']) {
  test('bounded recovery of slow GET headers: '+fault,async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const mock=mockAuth();
    const hold=Promise.withResolvers();
    let tries=0,active=0,peak=0,aborts=0,revoked=false;
    const auth=new authmod.ZoteroAuthority({groups:['123']},{now:()=>0,fetch:async(url,init)=>{
      const path=new URL(url).pathname;
      if (fault==='backoff' && path.endsWith('current'))
        return Response.json(current,{headers:{Backoff:'12'}});
      if(!path.includes('/items/'))return mock.fetch(url,init);
      tries++;
      peak=Math.max(peak,++active);
      try {
        if(tries===1){
          init.signal.addEventListener('abort',()=>{
            aborts++;
            if(fault==='revoked')revoked=true;
            hold.reject(init.signal.reason);
          },{once:true});
          await hold.promise;
        }
        if(fault==='denied')return new Response('',{status:403});
        return mock.fetch(url,init);
      } finally { active--; }
    }});
    const read=auth.inspect('dedicated-key','123','ABCDEFGH',false,undefined,{
      fresh:true,requireAdmin:fault==='background',
      beforeNetwork(){if(revoked)throw Error('revoked');},
    });
    await new Promise(r=>setImmediate(r));
    if(fault==='saturated')auth.inFlight+=3;
    t.mock.timers.tick(1600);
    const protectedCase=['saturated','background','backoff'].includes(fault);
    if(protectedCase)hold.resolve();
    if(['revoked','denied'].includes(fault))await assert.rejects(read);
    else assert.equal((await read).userId,'7');
    assert.equal(peak,1);
    assert.equal(tries,protectedCase||fault==='revoked'?1:2);
    assert.equal(aborts,protectedCase?0:1);
    assert.equal(auth.inFlight,fault==='saturated'?3:0);
    if(fault==='delay')assert.equal(auth.nextRecovery,10000);
  });
}

for (const scenario of ['normal','cold','uncalibrated','pressure','failed sibling','backoff','no spare',
  'stalled siblings','revoked','expired','different key','cooldown','slow site']) {
  test('early header recovery requires an isolated warm outlier: '+scenario,async t=>{
    t.mock.timers.enable({apis:['Date','setTimeout'],now:200000});
    const mock=mockAuth(), hold=Promise.withResolvers();
    let trials=0, cancelled=0, active=0, peak=0, revoked=false, live=false;
    const auth=new authmod.ZoteroAuthority({groups:['123']},{now:()=>Date.now(),fetch:async(url,opts)=>{
      const detail=url.includes('/items/');
      if(scenario!=='cold'||!live)opts.onReused?.();
      if(!live)return mock.fetch(url,opts);
      if(!detail){
        if(url.endsWith('current')){
          if(scenario==='failed sibling')return new Response(null,{status:403});
          if(scenario==='backoff')return Response.json(current,{headers:{Backoff:'12'}});
          if(scenario==='stalled siblings')await hold.promise;
        }
        return mock.fetch(url,opts);
      }
      peak=Math.max(peak,++active);
      try{
        if(++trials===1){
          await Promise.race([hold.promise,new Promise((_,reject)=>{
            opts.signal.addEventListener('abort',()=>{
              cancelled++;
              if(scenario==='revoked')revoked=true;
              reject(opts.signal.reason);
            },{once:true});
          })]);
        }
        if(scenario==='expired')return new Response(null,{status:401});
        if(scenario==='different key')return Response.json({...attachment,key:'BAD12345'});
        return mock.fetch(url,opts);
      } finally {active--;}
    }});
    const check=()=>auth.inspect('dedicated-key','123','ABCDEFGH',false,undefined,{
      fresh:true,canRetry:()=>scenario!=='pressure',
      beforeNetwork(){if(revoked)throw Object.assign(Error('session ended'),{status:401});},
    });
    for(let i=0;i<(scenario==='uncalibrated'?2:3);i++)await check();
    assert.equal(auth.headerTimes.length,3);
    if(scenario==='slow site')auth.headerTimes[2].ms=900;
    if(scenario==='no spare')auth.agent={freeSockets:{}};
    if(scenario==='cooldown')auth.nextRecovery=Date.now()+10000;
    live=true;
    const reading=check();
    const outcome=reading.then(v=>v,e=>e);
    await new Promise(r=>setImmediate(r));
    t.mock.timers.tick(679);
    assert.equal(cancelled,0);
    t.mock.timers.tick(1);
    if(['pressure','stalled siblings'].includes(scenario))t.mock.timers.tick(1000);
    await new Promise(r=>setImmediate(r));
    const retry=['normal','expired','different key','revoked'].includes(scenario);
    assert.equal(cancelled,Number(retry));
    hold.resolve();
    const result=await outcome;
    assert.equal(trials,retry&&scenario!=='revoked'?2:1);
    assert.equal(peak,1);
    assert.equal(auth.inFlight,0);
    assert.equal(auth.pendingGrants.size,0);
    if(['expired','different key','revoked','failed sibling'].includes(scenario)){
      assert.ok(result instanceof Error);
      assert.equal(auth.cache.size,0);
    } else assert.equal(result.userId,'7');
    if(scenario==='normal')assert.equal(auth.nextRecovery,Date.now()+10000);
  });
}

for (const phase of ['key','group','second failure','second leg fails','expired','key changed','removed',
  'denied','missing','redirect','throttled','busy','retry-after','backoff','pressure','cooldown',
  'pressure during delay','backoff during delay','write','sponsor','unbound','warming','other endpoint','invalid json']) {
  test('device session recovery: '+phase, {timeout:4000}, async t=>{
    t.mock.timers.enable({apis:['setTimeout','Date'],now:300000});
    const root=mockAuth();
    const paths=[];
    let signal,discarded=0,expired=false,spare=true;
    const auth=new authmod.ZoteroAuthority({groups:['123']},{now:()=>Date.now(),fetch:async(url,opts)=>{
      const key=url.endsWith('/keys/current');
      paths.push(key?'key':'group');
      const n=paths.length;
      if (phase==='group' && n===1) return root.fetch(url,opts);
      const first=phase==='group'?2:1;
      if(n>first){
        if(n===first+1)assert.equal(opts.signal,signal);
        if(phase==='second failure')return new Response(null,{status:500});
        if(phase==='second leg fails' && !key)return new Response(null,{status:502});
        if(phase==='key changed' && key)return Response.json({...current,userID:9});
        if(phase==='removed' && !key)return Response.json({id:123,data:{...group.data,members:[]}});
        return root.fetch(url,opts);
      }
      signal=opts.signal;
      if(phase==='invalid json')return new Response('{');
      const status=({denied:403,missing:404,redirect:302,throttled:429,busy:503,group:504,expired:502})[phase]??500;
      const headers=phase==='retry-after'?{'Retry-After':'6'}:phase==='backoff'?{Backoff:'9'}:{};
      return new Response(new ReadableStream({
        start(c){c.enqueue(new Uint8Array(16));c.close();},
        cancel(){discarded++;},
      }),{status,headers});
    }});
    if(phase==='cooldown')auth.nextRecovery=Date.now()+10000;
    const context={
      checkDeviceSession:phase!=='other endpoint',canRetry:()=>spare && phase!=='pressure',
      issuer:'7',recipient:phase==='unbound'?undefined:'8',
      requireAdmin:phase==='sponsor',
      queueSignal:phase==='warming'?new AbortController().signal:undefined,
      beforeNetwork(){if(expired)throw Error('expired');},
    };
    const task=auth.inspect('dedicated-key','123',null,phase==='write',undefined,context)
      .then(value=>value,error=>error);
    await new Promise(r=>setImmediate(r));
    const count=phase==='group'?2:1;
    assert.equal(paths.length,count);
    if(phase==='expired')expired=true;
    if(phase==='pressure during delay')spare=false;
    if(phase==='backoff during delay')auth.deferUntil=Date.now()+9000;
    t.mock.timers.tick(749);
    await new Promise(r=>setImmediate(r));
    assert.equal(paths.length,count);
    t.mock.timers.tick(1);
    const result=await task;
    const ok=phase==='key'||phase==='group';
    if(ok){
      assert.deepEqual(result,{userId:'8',write:true});
      assert.equal(discarded,1);
      assert.equal(auth.nextRecovery,310000);
    }else{
      assert.ok(result instanceof Error);
      assert.equal(auth.cache.size,0);
    }
    if(phase==='retry-after')assert.equal(auth.deferUntil,306000);
    if(phase==='backoff')assert.equal(auth.deferUntil,309000);
    if(phase==='throttled')assert.ok(auth.deferUntil>Date.now());
    if(phase==='group')assert.deepEqual(paths,['key','group','group']);
    else if(['key','removed','second leg fails'].includes(phase))assert.deepEqual(paths,['key','key','group']);
    else if(['second failure','key changed'].includes(phase))assert.deepEqual(paths,['key','key']);
    else assert.deepEqual(paths,['key']);
    assert.equal(auth.inFlight,0);
    assert.equal(auth.pendingGrants.size,0);
    assert.ok(!Object.hasOwn(context,'sessionRetried'));
  });
}

test('the original 15 second limit also covers the device retry delay',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:300000});
  let calls=0;
  const gate=Promise.withResolvers();
  const auth=new authmod.ZoteroAuthority({groups:['123']},{now:()=>Date.now(),fetch:async()=>{
    calls++;
    await gate.promise;
    return new Response(null,{status:500});
  }});
  const read=auth.inspect('dedicated-key','123',null,false,undefined,{
    checkDeviceSession:true,issuer:'7',recipient:'8',canRetry:()=>true,beforeNetwork(){},
  });
  const denied=assert.rejects(read,/authorization_unavailable/);
  await new Promise(r=>setImmediate(r));
  t.mock.timers.tick(14800);
  gate.resolve();
  await new Promise(r=>setImmediate(r));
  assert.equal(calls,1);
  assert.equal(auth.inFlight,1);
  t.mock.timers.tick(200);
  await denied;
  t.mock.timers.tick(900);
  assert.equal(calls,1);
  assert.equal(auth.inFlight,0);
  assert.equal(auth.cache.size,0);
});

test('simultaneous device sessions share one delayed recovery and never reuse an invalidated grant',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:300000});
  let calls=0;
  const auth=new authmod.ZoteroAuthority({groups:['123']},{now:()=>Date.now(),fetch:async()=>{
    calls++;
    return new Response(null,{status:500});
  }});
  const read=()=>auth.inspect('dedicated-key','123',null,false,undefined,{
    checkDeviceSession:true,issuer:'7',recipient:'8',canRetry:()=>true,beforeNetwork(){},
  });
  const results=Promise.allSettled([read(),read()]);
  await new Promise(r=>setImmediate(r));
  assert.equal(calls,2);
  assert.equal(auth.inFlight,1);
  assert.equal(auth.nextRecovery,310000);
  t.mock.timers.tick(750);
  assert.deepEqual((await results).map(r=>r.status),['rejected','rejected']);
  assert.equal(calls,2);
  assert.equal(auth.inFlight,0);
  assert.equal(auth.cache.size,0);
});

for (const scenario of ['isolated 502','isolated 504','late 502','expired session','double 502','second failure',
  'sibling denied','sibling backoff','backoff','retry-after','denial','throttle','503','redirect','invalid json',
  'pressure','cooldown','write','preparation','incomplete companions']) {
  test('gateway recovery shares the foreground slot: '+scenario, {timeout:4000},async t=>{
    t.mock.timers.enable({apis:['setTimeout','Date'],now:250000});
    const mock=mockAuth(), gate=Promise.withResolvers();
    let attempts=0, revoked=false, cancelled=0, pending=0, peak=0;
    const auth=new authmod.ZoteroAuthority({groups:['123']},{now:()=>Date.now(),fetch:async(url,opts)=>{
      peak=Math.max(peak,++pending);
      try{
        if(!url.includes('/items/')){
          if(url.endsWith('current')){
            if(scenario==='sibling denied')return new Response('',{status:403});
            if(scenario==='sibling backoff')return Response.json(current,{headers:{Backoff:'7'}});
            if(scenario==='double 502')return new Response('',{status:502});
            if(scenario==='incomplete companions')await gate.promise;
          }
          return mock.fetch(url,opts);
        }
        attempts++;
        if(attempts===2&&scenario!=='second failure')return mock.fetch(url,opts);
        assert.equal(attempts<=2,true);
        if(scenario==='invalid json')return new Response('{');
        if(scenario==='late 502')await gate.promise;
        const status=({'isolated 504':504,denial:403,throttle:429,'503':503,redirect:302})[scenario]??502;
        const headers=scenario==='backoff'?{Backoff:'8'}:scenario==='retry-after'?{'Retry-After':'12'}:{};
        return new Response(new ReadableStream({
          start(c){if(!['isolated 502','late 502','expired session'].includes(scenario))c.close();},
          cancel(){cancelled++;if(scenario==='expired session')revoked=true;},
        }),{status,headers});
      }finally{pending--;}
    }});
    if(scenario==='cooldown')auth.nextRecovery=Date.now()+10000;
    const task=auth.inspect('dedicated-key','123','ABCDEFGH',scenario==='write',undefined,{
      fresh:true,includeMetadata:scenario==='write',
      queueSignal:scenario==='preparation'?new AbortController().signal:undefined,
      canRetry:()=>scenario!=='pressure',
      beforeNetwork(){if(revoked)throw Error('revoked');},
    }).then(v=>v,e=>e);
    await new Promise(r=>setImmediate(r));
    if(scenario==='incomplete companions'){
      t.mock.timers.tick(651);
      await new Promise(r=>setImmediate(r));
    }
    gate.resolve();
    const result=await task;
    const ok=scenario.startsWith('isolated')||scenario==='late 502';
    assert.equal(attempts,ok||scenario==='second failure'?2:1);
    if(ok){
      assert.equal(result.userId,'7');
      assert.equal(auth.nextRecovery,Date.now()+10000);
    }else{
      assert.ok(result instanceof Error);
      assert.equal(auth.cache.size,0);
    }
    if(scenario==='retry-after')assert.equal(auth.deferUntil,Date.now()+12000);
    if(scenario==='backoff')assert.equal(auth.deferUntil,Date.now()+8000);
    if(['isolated 502','expired session','late 502'].includes(scenario))assert.equal(cancelled,1);
    assert.equal(auth.inFlight,0);
    assert.equal(auth.pendingGrants.size,0);
    assert.ok(peak<=3);
  });
}
test('an early retry never replaces already received headers, even for a slow 403 body',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const mock=mockAuth(), body=Promise.withResolvers();
  let calls=0,signal;
  const a=new authmod.ZoteroAuthority({groups:['123']},{fetch:async(url,opts)=>{
    if(!url.includes('/items/'))return mock.fetch(url,opts);
    calls++;
    opts.onReused();
    signal=opts.signal;
    return new Response(new ReadableStream({
      async pull(c){await body.promise;c.close();}
    }),{status:403});
  }});
  a.headerTimes[2]={samples:3,ms:370};
  const task=a.inspect('dedicated-key','123','ABCDEFGH',false,undefined,{fresh:true,canRetry:()=>true});
  await new Promise(r=>setImmediate(r));
  t.mock.timers.tick(2000);
  assert.equal(signal.aborted,false);
  body.resolve();
  await assert.rejects(task,/permission_denied/);
  assert.equal(calls,1);
});

test('a queued permission check uses one slot and reserves three for a live release', async () => {
  const m = mockAuth();
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let total = 0, active = 0, peak = 0, head = true;
  const authority = new authmod.ZoteroAuthority({ groups: ['123'] }, {
    fetch: async (...args) => {
      peak = Math.max(peak, ++active);
      total++;
      try {
        if (head) {
          head = false;
          entered.resolve();
          await resume.promise;
        }
        await new Promise(resolve => setImmediate(resolve));
        return await m.fetch(...args);
      } finally { active--; }
    },
  });
  const read = options => authority.inspect('dedicated-key','123','ABCDEFGH',false,undefined,options);
  const queued = read({ fresh: true, queueSignal: new AbortController().signal });
  await entered.promise;
  assert.equal(active, 1);
  assert.equal((await read({fresh: true})).userId, '7');
  assert.equal(peak, 4);
  assert.equal(total, 4);
  peak = active;
  resume.resolve();
  await queued;
  assert.equal(peak, 1);
  assert.equal(total, 6);
  m.state.down = true;
  await read({boundRead: true});
  await assert.rejects(read({fresh: true}), /authorization_unavailable/);
  assert.equal(authority.inFlight, 0);
});
test('handoff aborts slow queued API calls without poisoning the live release or granting the waiter', async () => {
  const m = mockAuth();
  const ac = new AbortController();
  const active = Promise.withResolvers(), started = Promise.withResolvers();
  let calls = 0;
  const a = new authmod.ZoteroAuthority({ groups: ['123'] }, {
    fetch: async (url, options) => {
      if (++calls === 1) {
        started.resolve();
        await new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
      }
      await active.promise;
      return m.fetch(url, options);
    },
  });
  const read = (id, ctx) => a.inspect('dedicated-key','123',id,false,undefined,{fresh:true,...ctx});
  const pre = read('XYZ12345',{queueSignal:ac.signal});
  await started.promise;
  const fresh = read('ABCDEFGH',{});
  ac.abort();
  await assert.rejects(pre, /authorization_unavailable/);
  active.resolve();
  assert.equal((await fresh).userId, '7');
  assert.equal(calls, 4);
  assert.equal(a.inFlight, 0);
  assert.equal(a.pendingGrants.size, 0);
  assert.ok(![...a.cache.keys()].some(k=>k.includes('XYZ12345')));
});

for (const mode of ['idle','aborted','busy','denied','redirect','throttled','revoked','normal']) {
  test('proxy header recovery: '+mode,async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const controller=new AbortController();
    let attempts=0,checks=0,active=0,peak=0;
    const gate=Promise.withResolvers();
    const code={denied:403,redirect:302,throttled:429}[mode]??200;
    const send=async signal=>{
      peak=Math.max(++active,peak);
      try {
        if (++attempts===1 && ['idle','aborted','busy','revoked'].includes(mode)) {
          signal.addEventListener('abort',()=>gate.reject(Object.assign(Error('stopped'),{code:'ABORT_ERR'})),{once:true});
          await gate.promise;
        }
        return {statusCode:code};
      } finally {active--;}
    };
    const result=cloudmod.proxyHeaders(send, controller.signal,()=>{
      checks++;
      if(mode==='revoked')throw Error('revoked');
    },1400,()=>mode!=='busy');
    await new Promise(r=>setImmediate(r));
    if(mode==='aborted')controller.abort();
    t.mock.timers.tick(1401);
    if(mode==='busy')gate.resolve();
    if(mode==='revoked'||mode==='aborted')await assert.rejects(result);
    else assert.equal((await result).statusCode,code);
    assert.equal(attempts,mode==='idle'?2:1);
    assert.equal(checks,['idle','revoked'].includes(mode)?1:0);
    assert.equal(peak,1);
  });
}
