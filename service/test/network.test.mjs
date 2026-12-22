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
