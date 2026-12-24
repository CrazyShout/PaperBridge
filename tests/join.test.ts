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
