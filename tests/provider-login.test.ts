import test from 'node:test';
import assert from 'node:assert/strict';
import { providerLogin, saveProviderLogin } from '../plugin/src/provider-login.ts';
import { GateError } from '../shared/model.ts';

for (const realm of ['PaperBridge OneDrive v1','PaperBridge Nutstore WebDAV v1'] as const) {
  test('Zotero 11 async vault preserves the exact binding for ' + realm, async () => {
    const saved: any[] = [];
    const logins = {
      async searchLoginsAsync(query: any) {
        assert.deepEqual(query, { origin:'chrome://paperbridge', httpRealm:realm });
        return saved;
      },
      findLogins() { assert.fail('obsolete getter'); },
      modifyLogin() { assert.fail('obsolete setter'); },
      async addLoginAsync(row: any) { saved.push(row); },
      async modifyLoginAsync(prev: any, row: any) {
        await Promise.resolve();
        assert.ok(saved.includes(prev));
        saved[saved.indexOf(prev)] = row;
      },
    };
    const h:any = { Services:{logins}, Components:{interfaces:{},classes:{
      '@mozilla.org/login-manager/loginInfo;1':{createInstance:()=>({
        init(origin:string,_:unknown,httpRealm:string,username:string,password:string){
          Object.assign(this,{origin,httpRealm,username,password});
        },
      })},
    }}};
    const live = () => {};
    saved.push({origin:'chrome://paperbridge',httpRealm:'unrelated',username:'a'},
      {origin:'chrome://unrelated',httpRealm:realm,username:'a'});
    assert.equal(await providerLogin(h,realm,'a'),undefined);
    await saveProviderLogin(h,realm,'a',{test:1},live);
    await saveProviderLogin(h,realm,'b',{test:2},live);
    await saveProviderLogin(h,realm,'a',{test:3},live);
    assert.equal(saved.length,4);
    assert.equal((await providerLogin(h,realm,'a')).password,'{"test":3}');
    assert.equal((await providerLogin(h,realm,'b')).password,'{"test":2}');
    await assert.rejects(saveProviderLogin(h,realm,'a',{test:4},()=>{throw new GateError('account_changed');}),/account_changed/);
    assert.equal(saved[2].password,'{"test":3}');
    saved.push(saved[2]);
    await assert.rejects(providerLogin(h,realm,'a'),/drive_vault/);
    logins.searchLoginsAsync = async () => { throw new Error('untrusted detail'); };
    await assert.rejects(providerLogin(h,realm,'b'), (e:any)=>e.code==='drive_vault'&&!e.message.includes('untrusted'));
  });
}
