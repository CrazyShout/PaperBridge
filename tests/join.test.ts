import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verificationText, parseVerification, suggestedContact, packagedProfile, saveTeamPackage } from '../plugin/src/join.ts';

const check = {group:'123',userId:'42',device:'a1bc2345',code:'FF22AA1234'};
test('the copy action emits only the four fields needed for private verification',()=>{
  const extra={...check,name:'Contact',email:'test@example.org',receipt:'private',origin:'https://example.org',token:'token'};
  const line=verificationText(extra);
  assert.deepEqual(parseVerification(line),check);
  assert(!/Contact|private|example|token|@/.test(line));
  assert.deepEqual(parseVerification('  '+line.replace(/ · /g,' \n· ')+' '),check);
});
test('reject ambiguous, truncated, URL-bearing and extra verification text',()=>{
  const line=verificationText(check);
  for (const msg of [line+line,line+' https://example.org',line.replace('123','0123'),line.slice(0,-1),
    line.replace('42','42\n56'),line+' '.repeat(300),line.replace('FF22','XZ22')])
    assert.equal(parseVerification(msg),undefined);
  assert.throws(()=>verificationText({...check,code:'FF22AA1234.'}));
});
test('contact defaults require a single unambiguous local address and clean display name',()=>{
  assert.deepEqual(suggestedContact({getCurrentName:()=> ' 林知远 ',getCurrentEmails:()=>['member@example.org']}),
    {name:'林知远',email:'member@example.org'});
  for (const emails of [undefined, [],['a@example.org','b@example.org'],['bad address'],['a@example.org\n']])
    assert.deepEqual(suggestedContact({getCurrentName:()=> 'a\nb',getCurrentEmails:()=>emails}), {name:'',email:''});
  assert.deepEqual(suggestedContact({getCurrentEmails(){throw Error('unavailable');}}),{name:'',email:''});
});
test('team setup never loads a profile from a remote or non-package URL',()=>{
  for (const rootURI of ['https://group.example.org/','file:///some/path/','jar:https://example.org/xpi!/',''])
    assert.equal(packagedProfile({rootURI} as any),undefined);
});
test('personal grants cannot be embedded and existing files are never replaced',async()=>{
  const profile={kind:'paperbridge-server-v2',mode:'baidu-openlist',groupId:'123',
    origin:'https://group.example.org', siteId:'11111111-2222-4333-8444-555555555555',
    storageNamespace:'test-namespace', hostKey:'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI'+'A'.repeat(43)};
  const h:any={IOUtils:{exists:async()=>true},Components:{}};
  for(const field of ['code','receipt','token','sessionToken','role','write','joinKey','apiKey','userId'])
    await assert.rejects(saveTeamPackage(h,'demo.xpi',{...profile,[field]:'forbidden'} as any,()=>true),/bad_server/);
  await assert.rejects(saveTeamPackage(h,'demo.xpi',profile as any,()=>true),/new_package/);
  h.IOUtils.exists=async()=>false;
  await assert.rejects(saveTeamPackage(h,'demo.xpi',profile as any,()=>false),/permission_denied/);
});

import { groupChoices, receiptDelay } from '../plugin/src/join.ts';
import { parseProfile } from '../plugin/src/invitation.ts';
const entry = {kind:'paperbridge-server-v2',mode:'baidu-openlist',groupId:'12',
  origin:'https://join.example.org', siteId:'11111111-2222-4333-8444-555555555555',
  storageNamespace:'team-example', hostKey:'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI'+'A'.repeat(43)} as const;
function directoryHost() {
  const groups = [12,13,14,15,16].map((groupID, i)=>({
    groupID, libraryID:i+2, name:'Same name', libraryType:i===3?'user':'group',
    archived:i===2, description:i===1?'group only':'[PaperBridge] https://not-a-service.example.org',
  }));
  return {Zotero:{Users:{getCurrentUserID:()=>42},Libraries:{get:(id:number)=>groups[id-2]},
    Groups:{getAll:()=>groups,getGroupIDFromLibraryID:(id:number)=>id===6?999:groups[id-2]?.groupID,
      getLibraryIDFromGroupID:(id:number)=>groups.find(g=>g.groupID===id)?.libraryID}}} as any;
}
test('discovery joins by group ID and ignores archived, personal, missing and inconsistent records',()=>{
  const h=directoryHost();
  const groups=['13','12','14','15','16','17'].map(groupId=>({...entry,groupId}));
  const matches=groupChoices(h,'42',{kind:'paperbridge-groups-v1',groups});
  assert.deepEqual(matches.map(m=>m.groupId),['12','13']);
  assert.equal(matches[0].server,groups[1]);
  assert.equal(matches[1].server,groups[0]);
  assert.equal(matches[0].name,matches[1].name);
  assert.equal(groupChoices(h,'42',entry).length,1);
  assert.deepEqual(groupChoices(h,'42',{...entry,groupId:'99'}),[]);
  assert.throws(()=>groupChoices(h,'41',entry),/account_changed/);
});
test('a group description signals availability only, it cannot set a host or supply permissions',()=>{
  const h=directoryHost();
  assert.deepEqual(groupChoices(h,'42'),[{groupId:'12',name:'Same name',server:undefined}]);
  h.Zotero.Groups.getAll()[0].description='PaperBridge docs and https://not-a-service.example.org';
  assert.deepEqual(groupChoices(h,'42'),[]);
});
test('a private group catalog is bounded and cannot mix in credentials or duplicate targets',()=>{
  const dir={kind:'paperbridge-groups-v1',groups:[entry]};
  assert.deepEqual(parseProfile(dir),dir);
  for (const candidate of [{...dir,role:'owner'}, {...dir,groups:[]}, {...dir,groups:[entry,entry]},
    {...dir,groups:[{...entry,sessionToken:'should-be-rejected'}]}, {...dir,groups:[{...entry,origin:'http://example.org'}]},
    {...dir,groups:Array.from({length:17},(_,i)=>({...entry,groupId:String(i+1)}))}])
    assert.throws(()=>parseProfile(candidate),/bad_server/);
});
test('approval polling staggers devices, backs off on errors and bounds steady load',()=>{
  assert.deepEqual([0,2,3,6,7,14,15,500].map(r=>receiptDelay(r,0,0)),[4000,4000,10000,10000,20000,20000,60000,60000]);
  assert.deepEqual([1,2,3,4,30].map(n=>receiptDelay(0,n,0)),[15000,30000,60000,120000,120000]);
  assert.equal(receiptDelay(0,0,.5),4750);
  let requests=0;
  for(let t=0; t<60000; t+=receiptDelay(requests++,0,0)) {}
  assert.ok(requests<=8);
});
